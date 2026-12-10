/**
 * One live voice call of a thread (port of omp 19.4.0's `LiveSessionController` for a caller-owned peer, and of the
 * Rust daemon's `supervisor/live.rs`): it opens the call, keeps its transcript lines, sends each request the voice
 * delegates to the thread as a prompt (a steer while the agent works), and appends the agent's progress and final
 * answer to the delegation so the voice tells the user. Prior finalized turns are quoted in the prompt (DMN-1668).
 * It follows the thread's events (`ctx.threads.follow`, handed to {@link LiveCall.threadEvent}) through the core reducer.
 * Its phase is `listening`, `working` while a delegation runs, or `muted`; the window's peer carries the audio, so
 * there are no levels and no `speaking` phase.
 * A call nobody spoke in for ten minutes, with no delegation running, ends. Every change of its
 * {@link LiveSession} goes to `changed`, which the plugin signals to the windows.
 */

import { reduce, type ThreadEvent, type ThreadState } from "@omfp/core";
import { withVoiceContext } from "./delegation.ts";
import { chunkContext, delegationAppend, type LiveClientMessage, type LiveServerEvent } from "./protocol.ts";
import { type LiveEndpoint, type LiveTimeouts, LiveTransport, STOPPED_WHILE_CONNECTING } from "./transport.ts";
import type { LiveLine, LiveOwner, LivePhase, LiveRole, LiveSession } from "./types.ts";

/** How long a call may go without a word and without a delegation running. */
export const LIVE_SILENCE_MS = 10 * 60_000;

/** What omp says when the `openai-codex` login is missing (kept: the readable message names it). */
export const NO_CODEX_LOGIN = "No Codex OAuth credential is available for a live call.";

/** The readable form of a live failure (DMN-104). */
export function liveErrorMessage(message: string): string {
  if (message.includes(NO_CODEX_LOGIN)) {
    return "live voice needs an `openai-codex` login: log in to OpenAI (ChatGPT Plus/Pro), then try again";
  }
  if (/Codex live signaling failed \(40[13]\)/.test(message)) {
    return "live voice: the `openai-codex` login was rejected; log in to OpenAI (ChatGPT Plus/Pro) again";
  }
  return `live voice failed: ${message}`;
}

export interface LiveCallOptions {
  sdpOffer: string;
  voice: string;
  instructions: string;
  endpoint: LiveEndpoint | undefined;
  codexAccess(): Promise<string>;
  timeouts: LiveTimeouts;
  /** Sends the voice's request to the thread: a prompt, or a steer while the agent works. */
  prompt(text: string, steer: boolean): Promise<unknown>;
  /** The call's session changed. */
  changed(): void;
  /** The call ended (stopped, or failed on `error`): the plugin forgets it. */
  ended(error: string | undefined): void;
}

export class LiveCall {
  #transport: LiveTransport | undefined;
  #state: ThreadState;
  #session: LiveSession;
  #muted = false;
  #ended = false;
  #delegation: string | undefined;
  /** The transcript's length when the running delegation was sent: its answer comes after. */
  #delegatedAt = 0;
  /** User turns already observed at the last delegation, including a turn still being transcribed. */
  #userTurnAtDelegation = 0;
  /** When the panel kept a longer streamed line, only the server's explicitly finalized text goes to the agent. */
  readonly #finalTexts = new WeakMap<LiveLine, string>();
  #silence: Timer | undefined;
  /** Aborted when the call ends: an opening still on its way gives up. */
  readonly #opening = new AbortController();
  readonly #lines: Record<LiveRole, { text: string; final: boolean; turn: number }> = {
    user: { text: "", final: false, turn: 0 },
    assistant: { text: "", final: false, turn: 0 },
  };

  constructor(
    readonly threadId: string,
    readonly owner: LiveOwner,
    state: ThreadState,
    private readonly options: LiveCallOptions,
  ) {
    this.#state = state;
    this.#session = { owner, phase: "connecting", transcript: [], context_end: state.transcript.length };
  }

  /** What the windows show of the call. */
  get session(): LiveSession {
    return this.#session;
  }

  /** The server's finalized speech in conversation order, without any provisional text retained by the panel. */
  get finalizedTurns(): { role: LiveRole; text: string }[] {
    return this.#session.transcript.flatMap((line) => {
      if (!line.final) return [];
      const text = this.#finalizedText(line);
      return text === "" ? [] : [{ role: line.role, text }];
    });
  }

  get muted(): boolean {
    return this.#muted;
  }

  /** Opens the call; resolves with the SDP answer, rejects (the call ended) when it cannot open. */
  async open(sessionId: string): Promise<string> {
    try {
      const transport = await LiveTransport.open({
        sdpOffer: this.options.sdpOffer,
        instructions: this.options.instructions,
        voice: this.options.voice,
        sessionId,
        endpoint: this.options.endpoint,
        codexAccess: this.options.codexAccess,
        timeouts: this.options.timeouts,
        signal: this.#opening.signal,
        onEvent: (event) => this.#liveEvent(event),
        onFailure: (message) => this.fail(message),
      });
      if (this.#ended) {
        transport.close();
        throw new Error(STOPPED_WHILE_CONNECTING);
      }
      this.#transport = transport;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.fail(message);
      throw new Error(liveErrorMessage(message));
    }
    this.#refreshPhase();
    this.#heard();
    return this.#transport.sdpAnswer;
  }

  /** Mutes or unmutes: the window silences its own track while the phase is `muted`. */
  mute(muted: boolean): void {
    this.#muted = muted;
    this.#refreshPhase();
  }

  /** Closes the call gracefully. */
  stop(): void {
    if (this.#ended) return;
    this.#send({ type: "session.close" });
    this.#end(undefined);
  }

  /** Ends the call on `message`. */
  fail(message: string): void {
    if (this.#ended) return;
    this.#setPhase("error");
    this.#end(liveErrorMessage(message));
  }

  /** One event of the thread, as the windows' reducer applies it. */
  threadEvent(event: ThreadEvent): void {
    if (this.#ended) return;
    this.#state = reduce(this.#state, event);
    if (event.kind === "process" && (event.state.state === "stopped" || event.state.state === "failed")) {
      // Nothing answers without a process (DMN-103): the call goes with it.
      this.stop();
      return;
    }
    if (event.kind !== "pi" || this.#delegation === undefined) return;
    const pi = event.event;
    if (pi.type === "message_end" && pi.message.role === "assistant" && pi.message.stopReason === "toolUse") {
      const progress = assistantText(pi.message.content);
      if (progress !== "") for (const chunk of chunkContext(progress)) this.#append(chunk, "commentary");
    } else if (pi.type === "agent_settled") {
      // Nothing more comes for this delegation: the voice always gets an answer, a failure's reason without text.
      const last = this.#state.transcript
        .slice(this.#delegatedAt)
        .findLast((entry) => entry.message.role === "assistant")?.message;
      const text = last?.role === "assistant" ? assistantText(last.content) : "";
      if (text !== "") this.#final(text);
      else if (pi.aborted || (last?.role === "assistant" && last.stopReason === "aborted")) {
        this.#final("The agent's work was cancelled before it answered.");
      } else if (last?.role === "assistant" && last.stopReason === "error") {
        this.#final(`The agent failed before it answered: ${last.errorMessage ?? "unknown error"}`);
      } else this.#final("The agent finished without an answer.");
    }
  }

  #end(error: string | undefined): void {
    this.#ended = true;
    this.#opening.abort();
    clearTimeout(this.#silence);
    this.#transport?.close();
    this.options.ended(error);
  }

  #liveEvent(event: LiveServerEvent): void {
    if (this.#ended) return;
    switch (event.type) {
      case "input_transcript.added":
        this.#heard();
        this.#addTranscript("user", event.text);
        return;
      case "output_transcript.added":
        this.#addTranscript("assistant", event.text);
        return;
      case "turn.done":
        this.#heard();
        this.#finishTranscript(event.role, event.transcript);
        return;
      case "delegation.created":
        this.#delegate(event.id, event.request);
        return;
      case "error":
        this.fail(event.message);
        return;
      default:
        return;
    }
  }

  #finalizedText(line: LiveLine): string {
    return this.#finalTexts.get(line) ?? line.text;
  }

  /** Sends the voice's request to the thread: a prompt, or a steer while the agent works. */
  #delegate(id: string, request: string): void {
    if (request === "") return;
    const transcript = this.#session.transcript;
    const latest = transcript.at(-1);
    // The sideband supplies no turn ID linking these events. Only an exact match to the newest observed line,
    // a newly seen and already finalized user turn, is safe to omit. Don't wait for pending turns to finalize.
    const repeatsLatest =
      latest?.role === "user" &&
      latest.final &&
      latest.turn > this.#userTurnAtDelegation &&
      this.#finalizedText(latest) === request;
    const text = withVoiceContext(request, transcript, repeatsLatest ? latest : undefined, (line) =>
      this.#finalizedText(line),
    );
    this.#userTurnAtDelegation = this.#lines.user.turn;
    this.#delegation = id;
    this.#delegatedAt = this.#state.transcript.length;
    this.#heard();
    this.#refreshPhase();
    this.options.prompt(text, !this.#state.settled).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      this.#final(`The agent could not take the request: ${message}`);
    });
  }

  #final(text: string): void {
    for (const chunk of chunkContext(`"Agent Final Message":\n\n${text}`)) this.#append(chunk);
    this.#delegation = undefined;
    this.#heard();
    this.#refreshPhase();
  }

  #append(text: string, channel?: "commentary"): void {
    const delegation = this.#delegation;
    if (delegation !== undefined) this.#send(delegationAppend(delegation, text, channel));
  }

  #send(message: LiveClientMessage): void {
    try {
      this.#transport?.send(message);
    } catch (error) {
      if (message.type !== "session.close") this.fail(error instanceof Error ? error.message : String(error));
    }
  }

  /** Someone spoke or the agent answered: the silence starts again. */
  #heard(): void {
    clearTimeout(this.#silence);
    this.#silence = setTimeout(() => {
      // Delegated work can take longer than the silence: the voice is waiting for it.
      if (this.#delegation !== undefined) this.#heard();
      else this.stop();
    }, LIVE_SILENCE_MS);
  }

  #refreshPhase(): void {
    this.#setPhase(this.#muted ? "muted" : this.#delegation !== undefined ? "working" : "listening");
  }

  #setPhase(phase: LivePhase): void {
    if (this.#session.phase === phase) return;
    this.#session = { ...this.#session, phase };
    this.options.changed();
  }

  /** A streamed piece of a turn's text: extends, replaces or starts the role's line (omp's coalescing). */
  #addTranscript(role: LiveRole, text: string): void {
    if (text === "") return;
    const line = this.#lines[role];
    let next: string;
    if (line.text === "") {
      line.turn += 1;
      next = text;
    } else if (line.final) {
      if (text === line.text || line.text.endsWith(text)) return;
      line.turn += 1;
      next = text;
    } else if (text.startsWith(line.text)) {
      next = text;
    } else if (line.text.endsWith(text)) {
      next = line.text;
    } else {
      next = line.text + text;
    }
    this.#store(role, next);
  }

  #finishTranscript(role: LiveRole, text: string): void {
    const finalized = text.trim();
    if (finalized === "") return;
    const line = this.#lines[role];
    if (line.text === "") line.turn += 1;
    else if (line.final) {
      if (text === line.text) return;
      line.turn += 1;
    }
    const next = !line.final && line.text.startsWith(text) && line.text.length > text.length ? line.text : text;
    this.#store(role, next, finalized);
  }

  /** Keeps the role's line as `text`: one line per role and turn, a later text replacing it until the final one. */
  #store(role: LiveRole, text: string, finalized?: string): void {
    const final = finalized !== undefined;
    const normalized = text.trim();
    if (normalized === "") return;
    const line = this.#lines[role];
    if (line.text === normalized && line.final === final) return;
    line.text = normalized;
    line.final = final;
    const kept: LiveLine = { role, turn: line.turn, text: normalized, final };
    const transcript = this.#session.transcript;
    const index = transcript.findIndex((known) => known.role === role && known.turn === line.turn);
    if (index !== -1 && transcript[index]?.final === true) return;
    if (finalized !== undefined && finalized !== normalized) this.#finalTexts.set(kept, finalized);
    this.#session = {
      ...this.#session,
      transcript: index === -1 ? [...transcript, kept] : transcript.with(index, kept),
    };
    this.options.changed();
  }
}

/** The visible text of an assistant message: its text blocks. */
function assistantText(content: readonly { type: string; text?: string }[] | undefined): string {
  return (content ?? [])
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("")
    .trim();
}
