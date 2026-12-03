/**
 * One live voice call of a thread (port of omp 19.4.0's `LiveSessionController` for a caller-owned peer, and of the
 * Rust daemon's `supervisor/live.rs`): it opens the call, keeps its transcript lines, sends each request the voice
 * delegates to the thread as a prompt (a steer while the agent works), and appends the agent's progress and final
 * answer to the delegation so the voice tells the user. It follows the thread's events (`ctx.threads.follow`, which
 * the plugin hands to {@link LiveCall.threadEvent}) through the core reducer. Its phase is `listening`, `working` while
 * a delegation runs, or `muted`; the window's peer carries the audio, so there are no levels and no `speaking` phase.
 * A call nobody spoke in for ten minutes, with no delegation running, ends (DMN-114). Every change of its
 * {@link LiveSession} goes to `changed`, which the plugin signals to the windows.
 *
 * A direct call (`mode: "direct"`, switchable mid-call with {@link LiveCall.setMode}) has no delegations: the voice
 * never answers on its own, each user turn it transcribes goes to the thread as the user's message with the direct
 * note (a steer while the agent works), and once the agent settles its last answer is said word for word
 * (`response.create`, Markdown left out), with optional spoken cues while it works. The voice says one thing at a
 * time: what comes while it speaks waits for its turn to end (or for the user to speak).
 */

import { reduce, type ThreadEvent, type ThreadState } from "@omfp/core";
import { progressCue, speakable } from "./context.ts";
import {
  chunkContext,
  delegationAppend,
  type LiveClientMessage,
  type LiveServerEvent,
  liveSessionUpdate,
  sessionContextAppend,
  speakVerbatim,
} from "./protocol.ts";
import { type LiveEndpoint, type LiveTimeouts, LiveTransport, STOPPED_WHILE_CONNECTING } from "./transport.ts";
import type { LiveLine, LiveMode, LiveOwner, LivePhase, LiveSession } from "./types.ts";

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
  /** How the voice works at the start. */
  mode: LiveMode;
  /** The voice's instructions in `mode`. */
  instructions(mode: LiveMode): string;
  /** The silent context appended when the call switches to `mode` (the window appends the first). */
  context(mode: LiveMode): string[];
  /** Appended to each message a direct call sends; nothing when empty. */
  directNote: string;
  /** A direct call's spoken cue on the agent's tool starts, at most one per this many ms; none when `undefined`. */
  progressMs: number | undefined;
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

type Role = LiveLine["role"];

export class LiveCall {
  #transport: LiveTransport | undefined;
  #state: ThreadState;
  #session: LiveSession;
  #muted = false;
  #ended = false;
  #mode: LiveMode;
  #delegation: string | undefined;
  /** A direct call sent the user's words: the agent's answer is said once it settles. */
  #spoken = false;
  /** The transcript's length when the running delegation or the first spoken words were sent: the answer comes after. */
  #delegatedAt = 0;
  /** The voice is saying what the call asked (`response.create`), until its turn ends or the user speaks. */
  #speaking = false;
  /** What a direct call's voice says next, once it is done speaking. */
  #toSay: string[] = [];
  /** When the voice last said a progress cue. */
  #cuedAt = Number.NEGATIVE_INFINITY;
  #silence: Timer | undefined;
  /** Aborted when the call ends: an opening still on its way gives up. */
  readonly #opening = new AbortController();
  readonly #lines: Record<Role, { text: string; final: boolean; turn: number }> = {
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
    this.#mode = options.mode;
    this.#session = {
      owner,
      mode: options.mode,
      phase: "connecting",
      transcript: [],
      context_end: state.transcript.length,
    };
  }

  /** What the windows show of the call. */
  get session(): LiveSession {
    return this.#session;
  }

  get muted(): boolean {
    return this.#muted;
  }

  /** Opens the call; resolves with the SDP answer, rejects (the call ended) when it cannot open. */
  async open(sessionId: string): Promise<string> {
    const opened = this.#mode;
    try {
      const transport = await LiveTransport.open({
        sdpOffer: this.options.sdpOffer,
        instructions: this.options.instructions(opened),
        voice: this.options.voice,
        mode: opened,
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
      // Switched while connecting: the session takes the mode now; the window appends that mode's context itself.
      const mode = this.#mode;
      if (mode !== opened)
        this.#send(liveSessionUpdate(this.options.instructions(mode), this.options.voice, mode, true));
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

  get mode(): LiveMode {
    return this.#mode;
  }

  /**
   * Switches how the voice works, mid-call: the session's turn detection and instructions for `mode`
   * (`session.update`), and its silent context. Work already sent to the agent is answered the new way. A call still
   * connecting takes it once its sideband opens.
   */
  setMode(mode: LiveMode): void {
    if (this.#ended || mode === this.#mode) return;
    this.#mode = mode;
    if (this.#transport !== undefined) {
      this.#send(liveSessionUpdate(this.options.instructions(mode), this.options.voice, mode, true));
      for (const chunk of this.options.context(mode)) this.#send(sessionContextAppend(chunk));
    }
    this.#session = { ...this.#session, mode };
    this.options.changed();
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
    if (event.kind !== "pi" || !this.#awaiting) return;
    const pi = event.event;
    if (pi.type === "message_end" && pi.message.role === "assistant" && pi.message.stopReason === "toolUse") {
      const progress = assistantText(pi.message.content);
      if (progress !== "" && this.#mode === "relay" && this.#delegation !== undefined) {
        for (const chunk of chunkContext(progress)) this.#append(chunk, "commentary");
      }
    } else if (pi.type === "tool_execution_start" && this.#mode === "direct") {
      this.#cue(pi.toolName);
    } else if (pi.type === "agent_settled") {
      // Nothing more comes for this request: the voice always gets an answer, a failure's reason without text.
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

  /** A delegation or spoken words wait for the agent's answer. */
  get #awaiting(): boolean {
    return this.#delegation !== undefined || this.#spoken;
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
        // The voice's turn ended, or the user spoke over what it was saying (or it never said it).
        this.#spoke();
        if (event.role === "user" && this.#mode === "direct") this.#tell(event.transcript.trim());
        return;
      case "speech.started":
        this.#speaking = true;
        return;
      case "speech.done":
        this.#spoke();
        return;
      case "delegation.created":
        // A direct call's voice delegates nothing; one it creates anyway is not the user's message.
        if (this.#mode === "relay") this.#delegate(event.id, event.request);
        return;
      case "error":
        this.fail(event.message);
        return;
      default:
        return;
    }
  }

  /** Sends the voice's request to the thread: a prompt, or a steer while the agent works. */
  #delegate(id: string, request: string): void {
    if (request === "") return;
    this.#delegation = id;
    this.#delegatedAt = this.#state.transcript.length;
    this.#heard();
    this.#refreshPhase();
    this.options.prompt(request, !this.#state.settled).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      this.#final(`The agent could not take the request: ${message}`);
    });
  }

  /** A direct call's user turn: the words go to the thread as the user's message with the note. */
  #tell(words: string): void {
    if (words === "") return;
    if (!this.#awaiting) this.#delegatedAt = this.#state.transcript.length;
    this.#spoken = true;
    this.#heard();
    this.#refreshPhase();
    const note = this.options.directNote.trim();
    this.options.prompt(note === "" ? words : `${words}\n\n${note}`, !this.#state.settled).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      this.#final(`The agent could not take the request: ${message}`);
    });
  }

  /** The agent's answer: appended to a relay call's delegation, said word for word by a direct call. */
  #final(text: string): void {
    if (this.#mode === "relay" && this.#delegation !== undefined) {
      for (const chunk of chunkContext(`"Agent Final Message":\n\n${text}`)) this.#append(chunk);
    } else {
      this.#toSay = [];
      this.#say(speakable(text));
    }
    this.#delegation = undefined;
    this.#spoken = false;
    this.#heard();
    this.#refreshPhase();
  }

  /** A progress cue for the tool `tool`, when the call has cues, the last is old enough and the voice is quiet. */
  #cue(tool: string): void {
    const every = this.options.progressMs;
    const now = performance.now();
    if (every === undefined || this.#speaking || now - this.#cuedAt < every) return;
    this.#cuedAt = now;
    this.#say(progressCue(tool));
  }

  /** Has the voice say `text`, now or once it is done speaking. */
  #say(text: string): void {
    if (text === "") return;
    if (this.#speaking) {
      this.#toSay.push(text);
      return;
    }
    this.#speaking = true;
    this.#send(speakVerbatim(text));
  }

  /** The voice is done speaking: the next thing to say, if any. */
  #spoke(): void {
    this.#speaking = false;
    const next = this.#toSay.shift();
    if (next !== undefined) this.#say(next);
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
      if (this.#awaiting) this.#heard();
      else this.stop();
    }, LIVE_SILENCE_MS);
  }

  #refreshPhase(): void {
    this.#setPhase(this.#muted ? "muted" : this.#awaiting ? "working" : "listening");
  }

  #setPhase(phase: LivePhase): void {
    if (this.#session.phase === phase) return;
    this.#session = { ...this.#session, phase };
    this.options.changed();
  }

  /** A streamed piece of a turn's text: extends, replaces or starts the role's line (omp's coalescing). */
  #addTranscript(role: Role, text: string): void {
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
    this.#store(role, next, false);
  }

  #finishTranscript(role: Role, text: string): void {
    if (text === "") return;
    const line = this.#lines[role];
    if (line.text === "") line.turn += 1;
    else if (line.final) {
      if (text === line.text) return;
      line.turn += 1;
    }
    const next = !line.final && line.text.startsWith(text) && line.text.length > text.length ? line.text : text;
    this.#store(role, next, true);
  }

  /** Keeps the role's line as `text`: one line per role and turn, a later text replacing it until the final one. */
  #store(role: Role, text: string, final: boolean): void {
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
