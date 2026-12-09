/** One Claude speech session: Dictate, routing, matched work, and interruptible playback (DMN-1603, DMN-1612, DMN-1617, DMN-1620, DMN-1621, DMN-1627, DMN-1630, DMN-1634, DMN-1635, DMN-1637, DMN-1639, DMN-1640, DMN-1641, DMN-1645, DMN-1646, DMN-1647, DMN-1648, DMN-1649, UI-1308). */
import type { AssistantMessage } from "@omfp/core";
import { type ClaudeTurnOutcome, createClaudeTurn } from "./claude-turn.ts";
import type { ClaudeWireEvent, ClaudeWireRequest, ClaudeWireResult } from "./claude-wire.ts";
import type { LiveActivity, LiveLine, LiveOwner, LiveSession } from "./types.ts";
import { clipVoiceText, MAX_VOICE_ENTRIES, MAX_VOICE_LINES, type VoiceMemory } from "./voice-memory.ts";
import {
  MAX_WORK_RESULT_INPUT,
  MAX_WORK_RESULT_TEXT,
  recentVoiceConversation,
  routeVoiceTurn,
  summarizeVoiceWork,
  type VoiceConversationEntry,
  type VoiceRouterDeps,
  type VoiceWorkResult,
} from "./voice-router.ts";
import { voiceDebug } from "./voice-router-debug.ts";
import { CLAUDE_PLAYBACK_AHEAD_MS } from "./window/claude-playback-limit.ts";

const MAX_QUEUE = 4;
const MAX_PLAYBACK = 512;
const POLL_MS = 80;
const STREAM_MS = 45_000;
const COMPLETION_MS = 45_000;
const PLAYBACK_GRACE_MS = 10_000; // Decoder flush, audio startup, and the window's acknowledgement.
const PCM_SAMPLES_PER_MS = 16; // Dictate wire: 16 kHz.
const DEFAULT_SILENCE_MS = 1_000;
const MIN_SILENCE_MS = 400;
const MAX_SILENCE_MS = 2_000;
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

export type ClaudePlayback =
  | { type: "audio"; audio: string; turn: number }
  | { type: "end"; turn: number; audioSentMs: number };

type Options = {
  wire: { request(request: ClaudeWireRequest): ClaudeWireResult };
  orgId: string;
  owner: LiveOwner;
  contextEnd: number;
  settled: boolean;
  silenceMs?: number;
  router: Pick<VoiceRouterDeps, "stream" | "search" | "searchProvidesAnswer" | "complete" | "schedule">;
  memory?: { restore?: VoiceMemory; remember(snapshot: VoiceMemory): void };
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
  hasSound: boolean;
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
    quietMs: Math.round(stt.quiet / PCM_SAMPLES_PER_MS),
  };
}

// Router chunks are bounded by its answer budget. Standalone speech always has one chunk.
type Speech = { chunks: string[]; complete: boolean; route?: AbortController };

type WarmSynthesis = { id: string; route: AbortController; startedAt: number; ready: boolean };

type Synthesis = {
  id: string;
  deadline: number;
  line: number;
  turn: number;
  speech: Speech;
  sending: boolean;
  sentFirst: boolean;
  receivedAudio: boolean;
  deliveredAudio: boolean;
  finished: boolean;
  startedAt?: number;
  firstTextAt?: number;
  warmReady?: boolean;
};

function boundedEvidence(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\p{Cs}$/u, "")
    .trim();
}

type Delegation = {
  utterance: string;
  payload: string;
  matched: boolean;
  admitted?: true;
  settled?: true;
  ignoreResult?: true;
  result?: VoiceWorkResult;
  revisions: { text: string }[];
};

type Completion = { expiresAt: number } & (
  | { result: VoiceWorkResult }
  | { controller: AbortController }
  | { spoken: string }
);

export class ClaudeCall {
  readonly owner: LiveOwner;
  readonly #options: Options;
  readonly #silenceSamples: number;
  readonly #lines: LiveLine[] = [];
  // Only finalized voice data. Helpers receive a bounded snapshot, never thread history.
  readonly #conversation: VoiceConversationEntry[] = [];
  readonly #speech: Speech[] = [];
  readonly #audio: ClaudePlayback[] = [];
  #phase: LiveSession["phase"] = "connecting";
  #dictationReady = false;
  #recentSearch?: string | undefined;
  #threadActivity = 0;
  #voiceAction = 0;
  #contextExcerpt = false;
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
  #lookup: AbortSignal | undefined;
  #reportedActivity: LiveActivity | undefined;
  #completion: Completion | undefined;
  #wakeSpeech: (() => void) | undefined;
  #threadSpeech: Delegation | undefined;

  constructor(options: Options) {
    this.#options = options;
    const { silenceMs } = options;
    const boundedMs =
      typeof silenceMs === "number" && Number.isFinite(silenceMs)
        ? Math.min(MAX_SILENCE_MS, Math.max(MIN_SILENCE_MS, silenceMs))
        : DEFAULT_SILENCE_MS;
    this.#silenceSamples = Math.round(boundedMs * PCM_SAMPLES_PER_MS);
    this.owner = options.owner;
    this.#busy = !options.settled;
    const restored = options.memory?.restore;
    if (restored) {
      this.#lines.push(...restored.lines);
      this.#conversation.push(...restored.conversation);
      this.#turns = restored.turns;
      this.#recentSearch = restored.recentSearch;
      this.#contextExcerpt = restored.excerpt === true;
    }
  }

  #saveMemory(): void {
    if (this.#stopped) return;
    if (this.#conversation.length > MAX_VOICE_ENTRIES) {
      this.#conversation.splice(0, this.#conversation.length - MAX_VOICE_ENTRIES);
      this.#contextExcerpt = true;
    }
    this.#options.memory?.remember({
      lines: this.#lines.filter((line) => line.final),
      conversation: this.#conversation.slice(),
      turns: this.#turns,
      ...(this.#contextExcerpt ? { excerpt: true } : {}),
      ...(this.#recentSearch === undefined ? {} : { recentSearch: this.#recentSearch }),
    });
  }

  #activity(): LiveActivity | undefined {
    if (this.#stopped) return undefined;
    if (this.#lookup && !this.#lookup.aborted) return "search";
    // The voice owns a pending prompt until admission fails, unrelated input arrives, or its run settles.
    if (this.#threadSpeech && !this.#threadSpeech.settled) return "delegation";
    return undefined;
  }

  get session(): LiveSession {
    const activity = this.#activity();
    return {
      owner: this.owner,
      backend: "claude",
      phase: this.#phase,
      dictationReady: this.#dictationReady,
      voiceAction: this.#voiceAction,
      ...(activity === undefined ? {} : { activity }),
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
    const samples = quietSamples(audio);
    stt.quiet = samples === 0 ? 0 : stt.quiet + samples;
    if (samples === 0) stt.hasSound = true;
    try {
      await this.#request({ op: "stt-audio", id: stt.id, audio });
      if (this.#dictation !== stt || stt.deadline !== undefined) return;
      if (stt.hasText && stt.quiet >= this.#silenceSamples) stt.turn.finish("silence");
    } catch (error) {
      if (this.#dictation === stt && stt.deadline === undefined) this.fail(error);
    }
  }

  finish(): void {
    this.#cancelCompletion();
    this.#dictation?.turn.finish();
  }

  async mute(muted: boolean): Promise<void> {
    this.#muted = muted;
    if (muted) {
      this.#cancelCompletion();
      this.#cancelDictation();
    }
    await this.#advance();
  }

  settled(settled: boolean, aborted = false): void {
    if (settled && this.#awaitingPrompt && !this.#sawAgentRun) return;
    const turn = this.#threadSpeech;
    this.#busy = !settled;
    if (settled) {
      // A route that captured this exact turn may report settlement even without an answer.
      if (!aborted && turn?.matched) turn.settled = true;
      if (!aborted && turn?.result) this.#rememberResult(turn);
      else this.#threadSpeech = undefined;
    } else {
      this.#cancelCompletion();
      if (turn?.settled) this.#threadSpeech = undefined;
      else if (turn) delete turn.result;
      this.#sawAgentRun = true;
      this.#threadActivity++;
    }
    void this.#advance().catch((error: unknown) => this.fail(error));
  }

  #rememberResult(turn: Delegation): void {
    // The RPC response and pi's live events may arrive in either order. Never commit on only one of them.
    if (this.#threadSpeech !== turn || !turn.admitted || !turn.settled || !turn.result) return;
    this.#threadSpeech = undefined;
    if (turn.ignoreResult) return;
    this.#conversation.push(turn.result);
    this.#saveMemory();
    if (!this.#options.router.complete || this.#muted || this.#dictation?.hasText) return;
    // A quick result can settle before the initial acknowledgement or a burst of microphone noise ends.
    this.#completion = { result: turn.result, expiresAt: performance.now() + COMPLETION_MS };
    this.#advanceCompletion();
  }

  #cancelCompletion(): void {
    const completion = this.#completion;
    this.#completion = undefined;
    if (completion && "controller" in completion) completion.controller.abort();
  }

  #idleForCompletion(): boolean {
    const stt = this.#dictation;
    return !(
      this.#stopped ||
      this.#muted ||
      this.#busy ||
      this.#awaitingPrompt ||
      this.#routing ||
      this.#tts ||
      this.#waitingForPlayback !== 0 ||
      this.#speech.length > 0 ||
      stt?.hasSound ||
      stt?.hasText ||
      stt?.deadline !== undefined
    );
  }

  #advanceCompletion(): void {
    const completion = this.#completion;
    if (!completion) return;
    if (performance.now() >= completion.expiresAt) {
      this.#cancelCompletion();
      return;
    }
    if (!this.#idleForCompletion()) return;
    if ("spoken" in completion) this.#enqueueSpeech({ chunks: [completion.spoken], complete: true });
    else if ("result" in completion && this.#options.router.complete) {
      void this.#prepareCompletion(completion, this.#options.router.complete);
    }
  }

  async #prepareCompletion(
    { result, expiresAt }: { result: VoiceWorkResult; expiresAt: number },
    complete: NonNullable<VoiceRouterDeps["complete"]>,
  ): Promise<void> {
    // Keep listening while the helper runs. Noise defers playback without throwing away its one summary attempt.
    const preparation = { controller: new AbortController(), expiresAt };
    this.#completion = preparation;
    try {
      const spoken = await summarizeVoiceWork(result, complete, preparation.controller.signal);
      if (this.#completion !== preparation) return;
      if (!spoken) voiceDebug("completion-summary", { reason: "invalid" });
      // Only a matched written answer reaches this path, even if its summary was rejected.
      this.#completion = { spoken: spoken ?? "La risposta è nel thread.", expiresAt };
      this.#advanceCompletion();
    } catch {
      if (this.#completion === preparation) voiceDebug("completion-summary", { reason: "failed" });
    } finally {
      if (this.#completion === preparation) this.#completion = undefined;
    }
  }

  threadAssistantEnd(message: AssistantMessage): void {
    const turn = this.#matchedWork();
    if (!turn || turn.ignoreResult) return;
    delete turn.result;
    // Only the last normal assistant answer can become evidence. Never take reasoning, tool-call narration,
    // tool output, provider errors, or partial deltas. A normal stop says nothing about whether the task succeeded.
    if (message.stopReason !== "stop") return;
    let prefix = "";
    for (const block of message.content ?? []) {
      if (block.type !== "text" || typeof block.text !== "string") continue;
      prefix += block.text.slice(0, MAX_WORK_RESULT_TEXT + 1 - prefix.length);
      if (prefix.length > MAX_WORK_RESULT_TEXT) break;
    }
    const text = boundedEvidence(prefix.slice(0, MAX_WORK_RESULT_TEXT));
    if (!text) return;
    turn.result = {
      role: "work_result",
      utterance: boundedEvidence(turn.utterance.slice(0, MAX_WORK_RESULT_INPUT)),
      text,
      ...(prefix.length > MAX_WORK_RESULT_TEXT ? { truncated: true } : {}),
    };
  }

  #matchedWork(): Delegation | undefined {
    return this.#busy && this.#sawAgentRun && this.#threadSpeech?.matched ? this.#threadSpeech : undefined;
  }

  /** Only the exact delegated prompt and its expected revisions preserve a live binding. */
  threadInput(text: string | undefined): void {
    this.#cancelCompletion();
    this.#threadActivity++;
    const turn = this.#threadSpeech;
    if (!turn) return;
    if (!turn.matched && text === turn.payload) turn.matched = true;
    else if (turn.matched && !turn.settled && turn.revisions[0]?.text === text && text !== undefined) {
      turn.revisions.shift();
      delete turn.result;
    } else this.#threadSpeech = undefined;
    void this.#advance().catch((error: unknown) => this.fail(error));
  }

  #enqueueSpeech(speech: Speech): boolean {
    if (this.#stopped || this.#speech.length >= MAX_QUEUE) return false;
    this.#cancelCompletion();
    this.#speech.push(speech);
    void this.#advance().catch((error: unknown) => this.fail(error));
    return true;
  }

  /** Drop audio and an in-flight voice reply; never cancel work already admitted to the thread. */
  interrupt(): void {
    if (this.#stopped) return;
    this.#routing?.abort();
    this.#routing = undefined;
    this.#cancelCompletion();
    this.#clearPlayback();
    void this.#advance().catch((error: unknown) => this.fail(error));
  }

  playback(): ClaudePlayback[] {
    const events = this.#audio.splice(0, 48);
    const tts = this.#tts;
    if (tts && events.some((event) => event.type === "audio" && event.turn === tts.turn)) tts.deliveredAudio = true;
    const end = events.find((event) => event.type === "end");
    if (end) {
      // Total synthesized audio can exceed what remains queued in the window. Until the end is
      // handed off, keep the separate deadline for the owner to collect the buffered events.
      this.#waitingForPlayback = Date.now() + Math.min(end.audioSentMs, CLAUDE_PLAYBACK_AHEAD_MS) + PLAYBACK_GRACE_MS;
    }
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
    this.#cancelCompletion();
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
      // Keep interrupted playback visible in this call, without treating its unfinished text as final context.
      if (!tts.deliveredAudio) this.#removeLine(tts.line);
      void this.#request({ op: "tts-cancel", id: tts.id }).catch(() => undefined);
      if (!this.#stopped) this.#options.changed();
    }
  }

  #trimTranscript(): void {
    // Interrupted rows can be non-final but inactive. Keep only the live stream rows pinned.
    while (this.#lines.length > MAX_VOICE_LINES) {
      const index = this.#lines.findIndex((_, i) => i !== this.#dictation?.line && i !== this.#tts?.line);
      if (index < 0) return;
      this.#removeLine(index);
    }
  }

  // Dropping one line must preserve the indexes of the active streams.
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

  #refresh(force = false): void {
    if (this.#stopped) return;
    const activity = this.#activity();
    const stt = this.#dictation;
    const ready = !this.#muted && stt !== undefined && stt.opensBy === undefined && stt.deadline === undefined;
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
    if (!force && phase === this.#phase && ready === this.#dictationReady && activity === this.#reportedActivity)
      return;
    this.#phase = phase;
    this.#dictationReady = ready;
    this.#reportedActivity = activity;
    this.#options.changed();
  }

  async #advance(forceRefresh = false): Promise<void> {
    if (this.#stopped) return;
    const hasSpeech = this.#tts !== undefined || this.#waitingForPlayback !== 0 || this.#speech.length > 0;
    const idle = !this.#busy && !this.#awaitingPrompt && !this.#routing;
    const canListen = !this.#muted && (this.#matchedWork() || (!hasSpeech && idle));
    if (!canListen && (this.#muted || this.#busy || hasSpeech)) this.#cancelDictation();
    const speech = this.#startSpeech();
    const dictate = canListen && !this.#dictation ? this.#openDictation() : undefined;
    this.#refresh(forceRefresh);
    this.#advanceCompletion();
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
        receivedAudio: false,
        deliveredAudio: false,
        finished: false,
        turn: this.#turns,
      };
      this.#tts = tts;
      this.#trimTranscript();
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
      hasSound: false,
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
    if (text === undefined && stt.line !== undefined) {
      this.#removeLine(stt.line);
      this.#options.changed();
    }
    if (this.#stopped || outcome.kind === "cancelled") return;
    if (text !== undefined) {
      this.#cancelCompletion();
      const previous = this.#conversation.slice();
      const excerpt = this.#contextExcerpt;
      this.#recordInput(text, stt.line);
      void this.#route(text, previous, excerpt).catch((error: unknown) => this.fail(error));
    }
    void this.#advance().catch((error: unknown) => this.fail(error));
  }

  #recordInput(text: string, index?: number): void {
    const clipped = clipVoiceText(text);
    if (index !== undefined) {
      const line = this.#lines[index];
      if (line) this.#lines[index] = { ...line, text: clipped, final: true };
      this.#options.changed();
    }
    this.#contextExcerpt ||= clipped !== text;
    this.#conversation.push({ role: "user", text: clipped });
    this.#saveMemory();
  }

  async #prompt(text: string): Promise<boolean> {
    this.#busy = true;
    this.#sawAgentRun = false;
    this.#awaitingPrompt = true;
    const { agentInvoked } = await this.#options.prompt(text);
    this.#awaitingPrompt = false;
    if (this.#stopped) return false;
    if (!agentInvoked) this.settled(true, true);
    else {
      this.#voiceAction++;
      this.#options.changed();
      // The final thread event may arrive before the prompt admission reply.
      if (!this.#busy) void this.#advance().catch((error: unknown) => this.fail(error));
    }
    return agentInvoked;
  }

  async #route(text: string, previous: VoiceConversationEntry[], excerpt: boolean): Promise<void> {
    const { router } = this.#options;
    this.#routing?.abort();
    this.#cancelWarm();
    const controller = new AbortController();
    this.#routing = controller;
    const conversation = recentVoiceConversation(previous);
    const search = router.search;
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
          ...(search
            ? {
                search: async (query, signal, onSources) => {
                  signal.throwIfAborted();
                  // The lookup's signal includes its own deadline; the provider need not honor it.
                  this.#lookup = signal;
                  const done = () => {
                    signal.removeEventListener("abort", done);
                    if (this.#lookup !== signal) return;
                    this.#lookup = undefined;
                    this.#refresh();
                  };
                  signal.addEventListener("abort", done, { once: true });
                  try {
                    this.#voiceAction++;
                    this.#refresh(true);
                    return await search.call(router, query, signal, onSources);
                  } finally {
                    done();
                  }
                },
              }
            : {}),
          ...(router.searchProvidesAnswer ? { searchProvidesAnswer: true } : {}),
          ...(router.schedule ? { schedule: router.schedule } : {}),
          rememberSearch: (query) => {
            this.#recentSearch = query;
          },
          rememberLookup: (lookup) => {
            // An injected search may return raw provider data. Only the hosted spoken-answer adapter may retain its answer.
            const result = router.searchProvidesAnswer
              ? lookup.result
              : lookup.result && "A public lookup returned evidence.";
            this.#conversation.push({ ...lookup, result });
            this.#saveMemory();
          },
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
          statusText: (pending) => {
            if (working && this.#matchedWork() === working) return pending;
            if (working?.settled && working.admitted && !working.ignoreResult && this.#threadActivity === activity) {
              if (this.#muted || this.#dictation?.hasText || this.#dictation?.deadline !== undefined) return undefined;
              // Don't repeat a stale "still working" or claim success. This reply replaces the unsolicited update.
              return working.result ? "La risposta è nel thread." : "Il lavoro non è più in corso.";
            }
            throw new Error("No matching voice work is active.");
          },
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
          delegate: async (payload, signal) => {
            signal.throwIfAborted();
            if (!canDelegate()) throw new Error("The thread is already working.");
            // A matching input can arrive before admission returns; the admitted prompt outlives the voice router.
            const turn: Delegation = { utterance: text, payload, matched: false, revisions: [] };
            this.#threadSpeech = turn;
            try {
              const prompt = this.#prompt(payload);
              this.#refresh();
              const admitted = await prompt;
              if (admitted && !signal.aborted && this.#recentSearch !== undefined) {
                this.#recentSearch = undefined;
                this.#saveMemory();
              }
              if (this.#threadSpeech !== turn) return;
              if (!admitted) this.#threadSpeech = undefined;
              else {
                turn.admitted = true;
                // A superseded admission cannot add a late result. Interruption must not cancel work
                // already admitted to the thread.
                if (signal.aborted) turn.ignoreResult = true;
                this.#rememberResult(turn);
              }
            } catch (error) {
              if (this.#threadSpeech === turn) this.#threadSpeech = undefined;
              this.#awaitingPrompt = false;
              if (!this.#sawAgentRun) this.#busy = false;
              throw error;
            } finally {
              void this.#advance().catch((failure: unknown) => this.fail(failure));
            }
          },
        },
        controller.signal,
        {
          ...(working ? { working: true } : this.#busy ? { busy: true } : {}),
          ...(this.#recentSearch === undefined ? {} : { recentSearch: this.#recentSearch }),
          ...(conversation.length === 0 ? {} : { conversation }),
          delegationConversation: previous,
          contextExcerpt: excerpt,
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
        // Match the Italian voice configured in claude-wire.ts. This is only a spoken fallback.
        await this.#queueSpeech(
          { chunks: ["Non sono riuscito a gestire la richiesta."], complete: true },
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
          if (event.text.trim()) this.#cancelCompletion();
          stt.turn.transcriptText(event.text);
          if (stt.line === undefined) {
            stt.line = this.#lines.push({ role: "user", text: event.text, final: false, turn: ++this.#turns }) - 1;
            this.#trimTranscript();
          } else {
            const previous = this.#lines[stt.line];
            if (previous) this.#lines[stt.line] = { ...previous, text: event.text };
          }
          this.#options.changed();
          stt.hasText ||= event.text.trim().length > 0;
          if (stt.hasText && stt.quiet >= this.#silenceSamples) stt.turn.finish("silence");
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
      // Do not lift the noise gate until the recovery poll has had a chance to see recognized text.
      if (this.#dictation === stt && stt.quiet >= this.#silenceSamples) stt.hasSound = false;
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
          tts.receivedAudio = true;
          this.#audio.push({ ...event, turn: tts.turn });
        } else if (event.type === "end" && "audioSentMs" in event) {
          if (!tts.finished) throw new Error("Claude finished speaking before the reply ended.");
          this.#tts = undefined;
          if (!tts.receivedAudio) {
            // No audio means nothing to acknowledge or retain. Advance without retrying already sent text.
            voiceDebug("synthesis-skipped", { reason: "no-audio" });
            this.#removeLine(tts.line);
            await this.#advance(true);
            break;
          }
          this.#audio.push({ type: "end", turn: tts.turn, audioSentMs: event.audioSentMs });
          this.#waitingForPlayback = -(Date.now() + STREAM_MS);
          const line = this.#lines[tts.line];
          if (line) {
            this.#lines[tts.line] = { ...line, final: true };
            this.#conversation.push({ role: "assistant", text: line.text });
            this.#saveMemory();
          }
          this.#options.changed();
        }
        if (this.#audio.length > MAX_PLAYBACK) throw new Error("Claude audio playback is not keeping up.");
      }
    }
    if (this.#waitingForPlayback !== 0 && Date.now() > Math.abs(this.#waitingForPlayback)) {
      throw new Error("Claude audio playback did not finish.");
    }
    this.#advanceCompletion();
  }
}
