/** One Claude speech session: turn coordination, optional routing, thread prompts and speech (DMN-1603, DMN-1606, DMN-1612, DMN-1617). */
import { type ClaudeTurnOutcome, createClaudeTurn } from "./claude-turn.ts";
import type { ClaudeWireEvent, ClaudeWireRequest, ClaudeWireResult } from "./claude-wire.ts";
import type { LiveLine, LiveOwner, LiveSession } from "./types.ts";
import { routeVoiceTurn, type VoiceRouterDeps } from "./voice-router.ts";

const MAX_SPEECH = 600;
const MAX_QUEUE = 4;
const MAX_PLAYBACK = 512;
const POLL_MS = 80;
const STREAM_MS = 45_000;
const QUIET_SAMPLES = 16_000; // One second at the Dictate wire's sample rate.
const QUIET_RMS = 400; // Around -38 dBFS, after the window's microphone processing.

/** Measure quiet input in PCM samples so slow transport, dropped frames and a disconnected mic aren't silence. */
function quietSamples(audio: string): number {
  const pcm = Buffer.from(audio, "base64");
  const samples = pcm.length >> 1;
  if (samples === 0 || pcm.length % 2 !== 0) return 0;
  let energy = 0;
  for (let offset = 0; offset < pcm.length; offset += 2) energy += pcm.readInt16LE(offset) ** 2;
  return energy < samples * QUIET_RMS ** 2 ? samples : 0;
}

export function spokenPrompt(text: string): string | undefined {
  const trimmed = text.trim();
  // thread.prompt also accepts application and shell commands; microphone input is not a command channel.
  return trimmed && !/^[!/]/.test(trimmed) ? text : undefined;
}

export function claudeSpeechText(input: unknown): string | undefined {
  if (typeof input !== "string") return undefined;
  const text = input.trim();
  return text && text.length <= MAX_SPEECH ? text : undefined;
}

export function claudeSpeechEvent(event: unknown): string | undefined {
  if (
    typeof event !== "object" ||
    event === null ||
    !("type" in event) ||
    event.type !== "tool_execution_end" ||
    !("toolName" in event) ||
    event.toolName !== "speak_live" ||
    !("isError" in event) ||
    event.isError !== false ||
    !("result" in event) ||
    typeof event.result !== "object" ||
    event.result === null ||
    !("details" in event.result)
  )
    return undefined;
  const { details } = event.result;
  return typeof details === "object" && details !== null && "claudeLiveSpeech" in details
    ? claudeSpeechText(details.claudeLiveSpeech)
    : undefined;
}

export type ClaudePlayback = { type: "audio"; audio: string } | { type: "end" };

type Options = {
  wire: { request(request: ClaudeWireRequest): ClaudeWireResult };
  orgId: string;
  chatId: string;
  owner: LiveOwner;
  contextEnd: number;
  settled: boolean;
  router?: Pick<VoiceRouterDeps, "stream" | "search">;
  prompt(text: string): Promise<{ agentInvoked: boolean }>;
  changed(): void;
  ended(error?: string): void;
  schedulePoll?(poll: () => Promise<void>): () => void;
};

type Dictation = {
  id: string;
  turn: ReturnType<typeof createClaudeTurn>;
  line?: number;
  quiet: number;
  hasText: boolean;
  opensBy?: number;
  deadline?: number;
};

export class ClaudeCall {
  readonly owner: LiveOwner;
  readonly #options: Options;
  readonly #lines: LiveLine[] = [];
  readonly #speech: string[] = [];
  readonly #audio: ClaudePlayback[] = [];
  #phase: LiveSession["phase"] = "connecting";
  #muted = false;
  #stopped = false;
  #busy: boolean;
  #dictation?: Dictation | undefined;
  #tts?: { id: string; deadline: number; line: number } | undefined;
  #waitingForPlayback = 0;
  #cancelPoll?: (() => void) | undefined;
  #turns = 0;
  #sawAgentRun = false;
  #awaitingPrompt = false;
  #routing: AbortController | undefined;
  #wakeSpeech: (() => void) | undefined;
  #threadSpeech: { utterance: string; matched: boolean } | undefined;

  constructor(options: Options) {
    this.#options = options;
    this.owner = options.owner;
    this.#busy = !options.settled;
  }

  get session(): LiveSession {
    return {
      owner: this.owner,
      backend: "claude",
      phase: this.#phase,
      transcript: this.#lines.slice(),
      context_end: this.#options.contextEnd,
    };
  }

  async open(): Promise<void> {
    if (this.#stopped) return;
    await this.#advance();
    this.#schedule();
  }

  async audio(audio: string): Promise<void> {
    const stt = this.#dictation;
    if (!stt || stt.deadline !== undefined || this.#phase !== "listening") return;
    try {
      await this.#request({ op: "stt-audio", id: stt.id, audio });
      if (this.#dictation !== stt || stt.deadline !== undefined) return;
      const samples = quietSamples(audio);
      stt.quiet = samples === 0 ? 0 : stt.quiet + samples;
      if (stt.hasText && stt.quiet >= QUIET_SAMPLES) stt.turn.finish();
    } catch (error) {
      if (this.#dictation === stt && stt.deadline === undefined) this.fail(error);
    }
  }

  finish(): void {
    this.#dictation?.turn.finish();
  }

  async mute(muted: boolean): Promise<void> {
    this.#muted = muted;
    if (muted) this.#cancelDictation();
    await this.#advance();
  }

  /** `agent_settled` can follow a tool that queued speech; mic stays paused until the playback ack. */
  settled(settled: boolean): void {
    if (!settled) this.#sawAgentRun = true;
    else {
      this.#threadSpeech = undefined;
      if (this.#awaitingPrompt && !this.#sawAgentRun) return;
    }
    this.#busy = !settled;
    if (!settled) this.#cancelDictation();
    void this.#advance().catch((error: unknown) => this.fail(error));
  }

  /** Only the first input after a delegation can bind explicit progress to this call. */
  threadInput(text: string | undefined): void {
    const turn = this.#threadSpeech;
    if (!turn) return;
    if (!turn.matched && text === turn.utterance) turn.matched = true;
    else this.#threadSpeech = undefined;
  }

  speakFromThread(text: string): boolean {
    if (this.#options.router && (!this.#threadSpeech?.matched || !this.#sawAgentRun)) return false;
    return this.speak(text);
  }

  speak(text: string): boolean {
    if (this.#stopped || this.#speech.length >= MAX_QUEUE) return false;
    this.#speech.push(text);
    this.#cancelDictation();
    void this.#advance().catch((error: unknown) => this.fail(error));
    return true;
  }

  playback(): ClaudePlayback[] {
    const events = this.#audio.splice(0, 48);
    if (events.some((event) => event.type === "end")) this.#waitingForPlayback = Date.now() + STREAM_MS;
    return events;
  }

  async played(): Promise<void> {
    if (this.#waitingForPlayback <= 0) return;
    this.#waitingForPlayback = 0;
    await this.#advance();
  }

  fail(error: unknown): void {
    if (this.#stopped) return;
    this.stop(error instanceof Error ? error.message : "Claude voice stopped unexpectedly.");
  }

  stop(error?: string): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#routing?.abort();
    this.#threadSpeech = undefined;
    this.#cancelPoll?.();
    this.#cancelDictation();
    const tts = this.#tts;
    this.#tts = undefined;
    if (tts) void this.#request({ op: "tts-cancel", id: tts.id }).catch(() => undefined);
    this.#speech.length = 0;
    this.#audio.length = 0;
    this.#options.ended(error);
  }

  async #request(request: ClaudeWireRequest): Promise<ClaudeWireEvent[]> {
    const { events } = this.#options.wire.request(request);
    for (const event of events) if (event.type === "error") throw new Error(event.message);
    return events;
  }

  #setPhase(phase: LiveSession["phase"]): void {
    if (this.#phase === phase) return;
    this.#phase = phase;
    this.#options.changed();
  }

  async #advance(): Promise<void> {
    if (this.#stopped || this.#tts || this.#waitingForPlayback !== 0) return;
    const text = this.#speech.shift();
    if (text !== undefined) {
      this.#wakeSpeech?.();
      this.#cancelDictation();
      const id = crypto.randomUUID();
      const line = this.#lines.push({ role: "assistant", text, final: false, turn: ++this.#turns }) - 1;
      this.#tts = { id, deadline: Date.now() + STREAM_MS, line };
      this.#setPhase("speaking");
      await this.#request({ op: "tts-open", id, orgId: this.#options.orgId, chatId: this.#options.chatId });
      if (this.#tts?.id !== id) return;
      await this.#request({ op: "tts-text", id, text });
      if (this.#tts?.id === id) await this.#request({ op: "tts-finish", id });
      return;
    }
    if (this.#muted || this.#busy || this.#routing) {
      this.#setPhase(this.#muted ? "muted" : "working");
      return;
    }
    if (this.#dictation) return;
    const id = crypto.randomUUID();
    const turn = createClaudeTurn({
      closeStream: () => {
        if (this.#dictation?.id !== id) return;
        this.#dictation.deadline = Date.now() + STREAM_MS;
        this.#setPhase("working");
        void this.#request({ op: "stt-finish", id }).catch((error: unknown) => {
          if (this.#dictation?.id === id) this.fail(error);
        });
      },
      onOutcome: (outcome) => this.#outcome(id, outcome),
    });
    this.#dictation = { id, turn, opensBy: Date.now() + STREAM_MS, quiet: 0, hasText: false };
    this.#setPhase("connecting");
    await this.#request({ op: "stt-open", id, orgId: this.#options.orgId, chatId: this.#options.chatId });
  }

  #cancelDictation(): void {
    const stt = this.#dictation;
    if (!stt) return;
    stt.turn.cancel();
    void this.#request({ op: "stt-cancel", id: stt.id }).catch(() => undefined);
  }

  #outcome(id: string, outcome: ClaudeTurnOutcome): void {
    const stt = this.#dictation;
    if (!stt || stt.id !== id) return;
    this.#dictation = undefined;
    const text = outcome.kind === "transcript" ? spokenPrompt(outcome.text) : undefined;
    if (stt.line !== undefined) {
      const line = this.#lines[stt.line];
      if (line && text !== undefined) this.#lines[stt.line] = { ...line, text, final: true };
      else this.#lines.splice(stt.line, 1);
      this.#options.changed();
    }
    if (this.#stopped || outcome.kind === "cancelled") return;
    if (text !== undefined) {
      const router = this.#options.router;
      if (router) void this.#route(text, router).catch((error: unknown) => this.fail(error));
      else void this.#prompt(text).catch((error: unknown) => this.fail(error));
    }
    void this.#advance().catch((error: unknown) => this.fail(error));
  }

  async #prompt(text: string): Promise<void> {
    this.#busy = true;
    this.#sawAgentRun = false;
    this.#awaitingPrompt = true;
    const { agentInvoked } = await this.#options.prompt(text);
    this.#awaitingPrompt = false;
    if (!agentInvoked) this.settled(true);
  }

  async #route(text: string, router: Pick<VoiceRouterDeps, "stream" | "search">): Promise<void> {
    const controller = new AbortController();
    this.#routing = controller;
    try {
      await routeVoiceTurn(
        text,
        {
          stream: (request, signal) => router.stream(request, signal),
          ...(router.search ? { search: router.search.bind(router) } : {}),
          speak: (sentence, signal) => this.#queueSpeech(sentence, signal),
          delegate: async (_utterance, signal) => {
            signal.throwIfAborted();
            if (this.#busy || this.#awaitingPrompt) throw new Error("The thread is already working.");
            // Prompt admission is not owned by the call. A matching input event can arrive before the RPC reply.
            this.#threadSpeech = { utterance: text, matched: false };
            try {
              await this.#prompt(text);
            } catch (error) {
              this.#threadSpeech = undefined;
              this.#awaitingPrompt = false;
              if (!this.#sawAgentRun) this.#busy = false;
              throw error;
            }
          },
        },
        controller.signal,
      );
    } catch {
      if (!controller.signal.aborted) await this.#queueSpeech("I couldn't route that request.", controller.signal);
    } finally {
      this.#routing = undefined;
      await this.#advance();
    }
  }

  async #queueSpeech(text: string, signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted();
      if (this.speak(text)) return;
      // A router has one producer at a time; wait for space instead of dropping a sentence or a failure notice.
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.#wakeSpeech = undefined;
          signal.removeEventListener("abort", wake);
          resolve();
        };
        this.#wakeSpeech = wake;
        signal.addEventListener("abort", wake, { once: true });
      });
    }
  }

  #schedule(): void {
    if (this.#stopped) return;
    const poll = async () => {
      try {
        await this.#poll();
        this.#schedule();
      } catch (error) {
        this.fail(error);
      }
    };
    if (this.#options.schedulePoll !== undefined) this.#cancelPoll = this.#options.schedulePoll(poll);
    else {
      const timer = setTimeout(() => void poll(), POLL_MS);
      this.#cancelPoll = () => clearTimeout(timer);
    }
  }

  async #poll(): Promise<void> {
    const stt = this.#dictation;
    const tts = this.#tts;
    if (stt) {
      if (stt.opensBy !== undefined && Date.now() > stt.opensBy) throw new Error("Claude did not start dictation.");
      if (stt.deadline !== undefined && Date.now() > stt.deadline) throw new Error("Claude did not finish dictation.");
      const events = await this.#request({ op: "poll", id: stt.id }).catch((error: unknown) => {
        if (this.#dictation === stt) throw error;
        return [];
      });
      for (const event of events) {
        if (this.#dictation !== stt) break;
        if (event.type === "open") {
          delete stt.opensBy;
          if (stt.deadline === undefined) this.#setPhase("listening");
        } else if (event.type === "transcript") {
          stt.turn.transcriptText(event.text);
          if (stt.line === undefined) {
            stt.line = this.#lines.push({ role: "user", text: event.text, final: false, turn: ++this.#turns }) - 1;
          } else {
            const previous = this.#lines[stt.line];
            if (previous) this.#lines[stt.line] = { ...previous, text: event.text };
          }
          this.#options.changed();
          stt.hasText ||= event.text.trim().length > 0;
          if (stt.hasText && stt.quiet >= QUIET_SAMPLES) stt.turn.finish();
        } else if (event.type === "endpoint") stt.turn.transcriptEndpoint();
        else if (event.type === "end" && "outcome" in event) {
          stt.turn.end(event.outcome);
        }
      }
    }
    if (tts && this.#tts === tts) {
      if (Date.now() > tts.deadline) throw new Error("Claude did not finish speaking.");
      const events = await this.#request({ op: "poll", id: tts.id });
      if (this.#tts !== tts) return;
      for (const event of events) {
        if (event.type === "audio") this.#audio.push(event);
        else if (event.type === "end" && "audioSentMs" in event) {
          this.#audio.push({ type: "end" });
          this.#tts = undefined;
          this.#waitingForPlayback = -(Date.now() + STREAM_MS);
          const line = this.#lines[tts.line];
          if (line) this.#lines[tts.line] = { ...line, final: true };
          this.#options.changed();
        }
        if (this.#audio.length > MAX_PLAYBACK) throw new Error("Claude audio playback is not keeping up.");
      }
    }
    if (this.#waitingForPlayback !== 0 && Date.now() > Math.abs(this.#waitingForPlayback)) {
      throw new Error("Claude audio playback did not finish.");
    }
  }
}
