/** One Claude speech session: Dictate, routing, bound progress, and interruptible playback (DMN-1603, DMN-1606, DMN-1612, DMN-1617, DMN-1620, DMN-1621, DMN-1627, DMN-1630, DMN-1634). */
import { type ClaudeTurnOutcome, createClaudeTurn } from "./claude-turn.ts";
import type { ClaudeWireEvent, ClaudeWireRequest, ClaudeWireResult } from "./claude-wire.ts";
import type { LiveLine, LiveOwner, LiveSession } from "./types.ts";
import {
  recentVoiceConversation,
  routeVoiceTurn,
  type VoiceConversationEntry,
  type VoiceRouterDeps,
} from "./voice-router.ts";
import { voiceDebug } from "./voice-router-debug.ts";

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
  owner: LiveOwner;
  contextEnd: number;
  settled: boolean;
  router?: Pick<VoiceRouterDeps, "stream" | "search" | "searchProvidesAnswer">;
  prompt(text: string): Promise<{ agentInvoked: boolean }>;
  revise?: NonNullable<VoiceRouterDeps["revise"]>;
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
  startedAt: number;
  finishedAt?: number;
};

// Capture-clock quiet excludes transport gaps; elapsed time includes the wire poll delay.
function dictationTiming(stt: Dictation, now = performance.now()) {
  return {
    ms: Math.round(now - stt.startedAt),
    quietMs: Math.round((stt.quiet * 1000) / QUIET_SAMPLES),
  };
}

// Router chunks are bounded by its answer budget. Standalone speech always has one chunk.
type Speech = { chunks: string[]; complete: boolean; route?: AbortController };

type WarmSynthesis = { id: string; route: AbortController; startedAt: number; ready: boolean };

type Synthesis = {
  id: string;
  deadline: number;
  line: number;
  speech: Speech;
  sending: boolean;
  sentFirst: boolean;
  finished: boolean;
  startedAt?: number;
  firstTextAt?: number;
  warmReady?: boolean;
};

type Delegation = {
  utterance: string;
  matched: boolean;
  latest?: string;
  revisions: { text: string }[];
};

export class ClaudeCall {
  readonly owner: LiveOwner;
  readonly #options: Options;
  readonly #lines: LiveLine[] = [];
  // The full finalized call conversation lives only here. Helpers receive a bounded snapshot, never thread history.
  readonly #conversation: VoiceConversationEntry[] = [];
  readonly #speech: Speech[] = [];
  readonly #audio: ClaudePlayback[] = [];
  #phase: LiveSession["phase"] = "connecting";
  #dictationReady = false;
  #recentSearch?: string | undefined;
  #threadActivity = 0;
  #muted = false;
  #stopped = false;
  #busy: boolean;
  #dictation?: Dictation | undefined;
  #tts?: Synthesis | undefined;
  #warm?: WarmSynthesis | undefined;
  #waitingForPlayback = 0;
  #cancelPoll?: (() => void) | undefined;
  #turns = 0;
  #sawAgentRun = false;
  #awaitingPrompt = false;
  #routing: AbortController | undefined;
  #wakeSpeech: (() => void) | undefined;
  #threadSpeech: Delegation | undefined;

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
      dictationReady: this.#dictationReady,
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
    if (!stt || !this.#dictationReady) return;
    try {
      await this.#request({ op: "stt-audio", id: stt.id, audio });
      if (this.#dictation !== stt || stt.deadline !== undefined) return;
      const samples = quietSamples(audio);
      stt.quiet = samples === 0 ? 0 : stt.quiet + samples;
      if (stt.hasText && stt.quiet >= QUIET_SAMPLES) stt.turn.finish("silence");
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

  settled(settled: boolean): void {
    if (settled && this.#awaitingPrompt && !this.#sawAgentRun) return;
    if (settled) this.#threadSpeech = undefined;
    else {
      this.#sawAgentRun = true;
      this.#threadActivity++;
    }
    this.#busy = !settled;
    void this.#advance().catch((error: unknown) => this.fail(error));
  }

  #matchedWork(): Delegation | undefined {
    return this.#busy && this.#sawAgentRun && this.#threadSpeech?.matched ? this.#threadSpeech : undefined;
  }

  /** Only the delegated input and its own subsequent steer messages belong to the call. */
  threadInput(text: string | undefined): void {
    this.#threadActivity++;
    const turn = this.#threadSpeech;
    if (!turn) return;
    if (!turn.matched && text === turn.utterance) turn.matched = true;
    else if (turn.matched && turn.revisions[0]?.text === text && text !== undefined) turn.revisions.shift();
    else this.#threadSpeech = undefined;
    void this.#advance().catch((error: unknown) => this.fail(error));
  }

  speakFromThread(text: string): boolean {
    const speech = claudeSpeechText(text);
    if (speech === undefined) return false;
    if (this.#options.router) {
      const turn = this.#matchedWork();
      if (!turn) return false;
      turn.latest = speech;
    }
    return this.speak(speech);
  }

  speak(text: string): boolean {
    return this.#enqueueSpeech({ chunks: [text], complete: true });
  }

  #enqueueSpeech(speech: Speech): boolean {
    if (this.#stopped || this.#speech.length >= MAX_QUEUE) return false;
    this.#speech.push(speech);
    void this.#advance().catch((error: unknown) => this.fail(error));
    return true;
  }

  /** Drop audio and an in-flight voice reply; never cancel work already admitted to the thread. */
  interrupt(): void {
    if (this.#stopped) return;
    this.#routing?.abort();
    this.#routing = undefined;
    this.#clearPlayback();
    void this.#advance().catch((error: unknown) => this.fail(error));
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
    this.#clearPlayback();
    this.#lines.length = 0;
    this.#conversation.length = 0;
    this.#recentSearch = undefined;
    this.#options.ended(error);
  }

  #clearPlayback(): void {
    this.#cancelWarm();
    const tts = this.#tts;
    this.#tts = undefined;
    this.#waitingForPlayback = 0;
    this.#speech.length = 0;
    this.#audio.length = 0;
    if (tts) {
      this.#removeLine(tts.line);
      void this.#request({ op: "tts-cancel", id: tts.id }).catch(() => undefined);
      if (!this.#stopped) this.#options.changed();
    }
  }

  // Dictate and synthesis may coexist: dropping a provisional line must preserve the other's index.
  #removeLine(index: number): void {
    this.#lines.splice(index, 1);
    if (this.#dictation?.line !== undefined && this.#dictation.line > index) this.#dictation.line--;
    if (this.#tts && this.#tts.line > index) this.#tts.line--;
  }

  async #request(request: ClaudeWireRequest): Promise<ClaudeWireEvent[]> {
    return this.#wireRequest(request);
  }

  #wireRequest(request: ClaudeWireRequest): ClaudeWireEvent[] {
    const { events } = this.#options.wire.request(request);
    for (const event of events) if (event.type === "error") throw new Error(event.message);
    return events;
  }

  #openWarm(route: AbortController): void {
    const warm = { id: crypto.randomUUID(), route, startedAt: performance.now(), ready: false };
    this.#warm = warm;
    try {
      // This only starts the handshake. Track the ID before issuing open so stop can cancel it while connecting.
      this.#wireRequest({ op: "tts-open", id: warm.id, orgId: this.#options.orgId });
    } catch {
      this.#cancelWarm(route);
    }
  }

  #cancelWarm(route?: AbortController): void {
    const warm = this.#warm;
    if (!warm || (route && warm.route !== route)) return;
    this.#warm = undefined;
    void this.#request({ op: "tts-cancel", id: warm.id }).catch(() => undefined);
  }

  #pollWarm(): void {
    const warm = this.#warm;
    if (!warm) return;
    try {
      for (const event of this.#wireRequest({ op: "poll", id: warm.id })) {
        if (event.type !== "open") {
          this.#cancelWarm(warm.route);
          return;
        }
        warm.ready = true;
      }
    } catch {
      this.#cancelWarm(warm.route);
    }
  }

  #refresh(): void {
    const stt = this.#dictation;
    const ready =
      !this.#stopped && !this.#muted && stt !== undefined && stt.opensBy === undefined && stt.deadline === undefined;
    const phase =
      this.#tts || this.#waitingForPlayback !== 0
        ? "speaking"
        : this.#muted
          ? "muted"
          : ready
            ? "listening"
            : stt?.opensBy !== undefined
              ? "connecting"
              : "working";
    if (phase === this.#phase && ready === this.#dictationReady) return;
    this.#phase = phase;
    this.#dictationReady = ready;
    this.#options.changed();
  }

  async #advance(): Promise<void> {
    if (this.#stopped) return;
    const hasSpeech = this.#tts !== undefined || this.#waitingForPlayback !== 0 || this.#speech.length > 0;
    const canListen = !this.#muted && (this.#matchedWork() || (!this.#busy && !this.#routing && !hasSpeech));
    if (!canListen && (this.#muted || this.#busy || hasSpeech)) this.#cancelDictation();
    const speech = this.#startSpeech();
    const dictate = canListen && !this.#dictation ? this.#openDictation() : undefined;
    this.#refresh();
    await Promise.all([speech, dictate]);
  }

  async #startSpeech(): Promise<void> {
    if (this.#waitingForPlayback !== 0) return;
    let tts = this.#tts;
    const opening = tts === undefined;
    if (!tts) {
      const speech = this.#speech.shift();
      const text = speech?.chunks[0];
      if (!speech || text === undefined) return;
      this.#wakeSpeech?.();
      const line = this.#lines.push({ role: "assistant", text, final: false, turn: ++this.#turns }) - 1;
      tts = {
        id: crypto.randomUUID(),
        deadline: Date.now() + STREAM_MS,
        line,
        speech,
        sending: false,
        sentFirst: false,
        finished: false,
      };
      this.#tts = tts;
    }
    if (tts.sending || tts.finished) return;
    tts.sending = true;
    const { speech } = tts;
    try {
      if (opening) {
        this.#options.changed();
        if (this.#tts !== tts) return;
        if (this.#warm && this.#warm.route === speech.route) {
          // Check for a known failure immediately before the first text. An in-progress handshake is fine:
          // the wire buffers frames. There is no await between this check and the first text request.
          this.#pollWarm();
          const warm = this.#warm;
          if (warm && warm.route === speech.route) {
            this.#warm = undefined;
            tts.id = warm.id;
            tts.startedAt = warm.startedAt;
            tts.warmReady = warm.ready;
          }
        }
        if (tts.startedAt === undefined) {
          tts.startedAt = performance.now();
          await this.#request({ op: "tts-open", id: tts.id, orgId: this.#options.orgId });
        }
      }
      const { id } = tts;
      while (this.#tts === tts) {
        const chunk = speech.chunks.shift();
        if (chunk === undefined) {
          if (speech.complete) {
            tts.finished = true;
            await this.#request({ op: "tts-finish", id });
          }
          break;
        }
        // The wire concatenates text chunks. Restore the separator trimmed by the sentence splitter.
        const text = tts.sentFirst ? ` ${chunk}` : chunk;
        if (tts.sentFirst) {
          const line = this.#lines[tts.line];
          if (line) this.#lines[tts.line] = { ...line, text: line.text + text };
          this.#options.changed();
        }
        if (this.#tts !== tts) break;
        tts.firstTextAt ??= performance.now();
        tts.sentFirst = true;
        // Never retry after a text request: a failure does not prove that the provider received nothing.
        await this.#request({ op: "tts-text", id, text });
      }
    } catch (error) {
      if (this.#tts === tts) throw error;
    } finally {
      tts.sending = false;
    }
  }

  async #openDictation(): Promise<void> {
    const id = crypto.randomUUID();
    const turn = createClaudeTurn({
      closeStream: (reason) => {
        const stt = this.#dictation;
        if (stt?.id !== id) return;
        stt.finishedAt = performance.now();
        stt.deadline = Date.now() + STREAM_MS;
        voiceDebug("stt-finish", { ...dictationTiming(stt, stt.finishedAt), reason });
        this.#refresh();
        void this.#request({ op: "stt-finish", id }).catch((error: unknown) => {
          if (this.#dictation?.id === id) this.fail(error);
        });
      },
      onOutcome: (outcome) => this.#outcome(id, outcome),
    });
    this.#dictation = {
      id,
      turn,
      opensBy: Date.now() + STREAM_MS,
      quiet: 0,
      hasText: false,
      startedAt: performance.now(),
    };
    try {
      await this.#request({ op: "stt-open", id, orgId: this.#options.orgId, chatId: crypto.randomUUID() });
    } catch (error) {
      if (this.#dictation?.id === id) throw error;
    }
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
    if (!this.#stopped) this.#refresh();
    const text = outcome.kind === "transcript" ? spokenPrompt(outcome.text) : undefined;
    if (stt.line !== undefined) {
      const line = this.#lines[stt.line];
      if (line && text !== undefined) this.#lines[stt.line] = { ...line, text, final: true };
      else this.#removeLine(stt.line);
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

  async #route(
    text: string,
    router: Pick<VoiceRouterDeps, "stream" | "search" | "searchProvidesAnswer">,
  ): Promise<void> {
    this.#routing?.abort();
    this.#cancelWarm();
    const controller = new AbortController();
    this.#routing = controller;
    const conversation = recentVoiceConversation(this.#conversation);
    this.#conversation.push({ role: "user", text });
    const working = this.#matchedWork();
    const activity = this.#threadActivity;
    const canDelegate = () => !this.#busy && !this.#awaitingPrompt && this.#threadActivity === activity;
    const requireWork = () => {
      if (!working || this.#matchedWork() !== working) throw new Error("No matching voice work is active.");
      return working;
    };
    const revise = this.#options.revise;
    let reply: Speech | undefined;
    try {
      this.#openWarm(controller);
      const routed = await routeVoiceTurn(
        text,
        {
          stream: (request, signal) => router.stream(request, signal),
          ...(router.search ? { search: router.search.bind(router) } : {}),
          ...(router.searchProvidesAnswer ? { searchProvidesAnswer: true } : {}),
          rememberSearch: (query) => {
            this.#recentSearch = query;
          },
          rememberLookup: (lookup) => this.#conversation.push(lookup),
          speak: (sentence, signal, kind) => {
            if (kind === "standalone") {
              return this.#queueSpeech({ chunks: [sentence], complete: true, route: controller }, signal);
            }
            signal.throwIfAborted();
            if (!reply) {
              reply = { chunks: [sentence], complete: false, route: controller };
              return this.#queueSpeech(reply, signal);
            }
            reply.chunks.push(sentence);
            return this.#advance().catch((error: unknown) => this.fail(error));
          },
          status: () => requireWork().latest,
          ...(revise === undefined
            ? {}
            : {
                revise: async (utterance, signal) => {
                  signal.throwIfAborted();
                  const turn = requireWork();
                  if (turn.revisions.length >= MAX_QUEUE) throw new Error("Too many revisions are pending.");
                  const revision = { text: utterance };
                  turn.revisions.push(revision);
                  try {
                    await revise(utterance, signal);
                  } catch (error) {
                    const index = turn.revisions.indexOf(revision);
                    if (index >= 0) turn.revisions.splice(index, 1);
                    throw error;
                  }
                },
              }),
          canDelegate,
          delegate: async (utterance, signal) => {
            signal.throwIfAborted();
            if (!canDelegate()) throw new Error("The thread is already working.");
            // A matching input can arrive before admission returns; the admitted prompt outlives the voice router.
            this.#threadSpeech = { utterance, matched: false, revisions: [] };
            try {
              await this.#prompt(utterance);
              this.#recentSearch = undefined;
            } catch (error) {
              this.#threadSpeech = undefined;
              this.#awaitingPrompt = false;
              if (!this.#sawAgentRun) this.#busy = false;
              void this.#advance().catch((failure: unknown) => this.fail(failure));
              throw error;
            }
          },
        },
        controller.signal,
        {
          ...(working ? { working: true } : this.#busy ? { busy: true } : {}),
          ...(this.#recentSearch === undefined ? {} : { recentSearch: this.#recentSearch }),
          ...(conversation.length === 0 ? {} : { conversation }),
        },
      ).then(
        () => true,
        () => false,
      );
      if (!routed) this.#cancelWarm(controller);
      if (reply) {
        reply.complete = true;
        void this.#advance().catch((error: unknown) => this.fail(error));
      }
      if (!routed && !controller.signal.aborted) {
        await this.#queueSpeech(
          { chunks: ["I couldn't route that request."], complete: true },
          controller.signal,
        ).catch((error: unknown) => {
          if (!controller.signal.aborted) throw error;
        });
      }
    } finally {
      this.#cancelWarm(controller);
      if (this.#routing === controller) {
        this.#routing = undefined;
        await this.#advance();
      }
    }
  }

  async #queueSpeech(speech: Speech, signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted();
      if (this.#enqueueSpeech(speech)) return;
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
    this.#pollWarm();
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
          this.#refresh();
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
          if (stt.hasText && stt.quiet >= QUIET_SAMPLES) stt.turn.finish("silence");
        } else if (event.type === "endpoint") {
          voiceDebug("stt-endpoint", { ...dictationTiming(stt), draining: stt.finishedAt !== undefined });
          stt.turn.transcriptEndpoint();
        } else if (event.type === "end" && "outcome" in event) {
          const now = performance.now();
          voiceDebug("stt-final", {
            ...dictationTiming(stt, now),
            outcome: event.outcome,
            ...(stt.finishedAt === undefined ? {} : { drainMs: Math.round(now - stt.finishedAt) }),
          });
          stt.turn.end(event.outcome);
        }
      }
    }
    if (tts && this.#tts === tts) {
      if (Date.now() > tts.deadline) throw new Error("Claude did not finish speaking.");
      const events = await this.#request({ op: "poll", id: tts.id }).catch((error: unknown) => {
        if (this.#tts === tts) throw error;
        return [];
      });
      if (this.#tts !== tts) return;
      for (const event of events) {
        if (event.type === "audio") {
          if (tts.startedAt !== undefined && tts.firstTextAt !== undefined) {
            const now = performance.now();
            voiceDebug("tts-first-audio", {
              ms: Math.round(now - tts.startedAt),
              firstTextToAudioMs: Math.round(now - tts.firstTextAt),
              warm: tts.warmReady !== undefined,
              ...(tts.warmReady === undefined ? {} : { readyBeforeText: tts.warmReady }),
              streamStillOpen: !tts.finished,
            });
            delete tts.startedAt;
          }
          this.#audio.push(event);
        } else if (event.type === "end" && "audioSentMs" in event) {
          if (!tts.finished) throw new Error("Claude finished speaking before the reply ended.");
          this.#audio.push({ type: "end" });
          this.#tts = undefined;
          this.#waitingForPlayback = -(Date.now() + STREAM_MS);
          const line = this.#lines[tts.line];
          if (line) {
            this.#lines[tts.line] = { ...line, final: true };
            if (this.#options.router) this.#conversation.push({ role: "assistant", text: line.text });
          }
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
