// Route final Dictate text to a short answer, lookup, or thread action (DMN-1616, DMN-1620, DMN-1630).

import { voiceDebug } from "./voice-router-debug.ts";

export type VoiceRouterEvent =
  | { type: "text"; delta: string }
  | { type: "search"; query: string }
  | { type: "delegate" | "deepen" | "status" | "revise"; spoken?: string };

type VoiceLookup = { role: "lookup"; query: string; result: string | null; foundSources?: boolean };
export type VoiceConversationEntry = { role: "user" | "assistant"; text: string } | VoiceLookup;

/** Keep the newest complete entries within 8 KiB of serialized JSON, separate from the current input and reply. */
export function recentVoiceConversation(entries: readonly VoiceConversationEntry[]): VoiceConversationEntry[] {
  let start = entries.length;
  let bytes = 2; // JSON array brackets
  while (start > 0) {
    const entry = entries[start - 1];
    if (!entry) break;
    bytes += Buffer.byteLength(JSON.stringify(entry)) + (start === entries.length ? 0 : 1);
    if (bytes > 8_192) break;
    start--;
  }
  return entries.slice(start);
}

interface VoiceRouterWork {
  /** Finalized speech and lookup outcomes from this call, before the current utterance. */
  conversation?: readonly VoiceConversationEntry[];
  /** A matched active delegation can be queried or revised, but cannot take another delegation. */
  working?: boolean;
  /** An unrelated turn is active; do not delegate or act on it. */
  busy?: boolean;
  /** The previous public query in this live session, only for a follow-up or escalation. */
  recentSearch?: string;
}

type Decision = Exclude<VoiceRouterEvent, { type: "text" }>;

export interface VoiceRouterRequest extends VoiceRouterWork {
  utterance: string;
  allowSearch: boolean;
  /** Present only on the answer-only second pass. Untrusted data, or null when the lookup failed. */
  searchResult?: string | null;
  searchFoundSources?: boolean;
}

export interface VoiceRouterDeps {
  /** Yield text deltas OR a single validated, complete decision. Never yield partial tool calls. */
  stream(request: VoiceRouterRequest, signal: AbortSignal): AsyncIterable<VoiceRouterEvent>;
  /** Streamed sentences in this route share playback; action acknowledgements and status stand alone. */
  speak(text: string, signal: AbortSignal, kind: "streamed" | "standalone"): void | Promise<void>;
  delegate(utterance: string, signal: AbortSignal): void | Promise<void>;
  /** Recheck admission before acknowledging: the thread may have started while the router was classifying. */
  canDelegate?(): boolean;
  status?(utterance: string, signal: AbortSignal): string | undefined | Promise<string | undefined>;
  revise?(utterance: string, signal: AbortSignal): void | Promise<void>;
  search?(query: string, signal: AbortSignal, onSources?: () => void): Promise<string>;
  /** First-party hosted adapter already produces a short grounded answer, not raw snippets. */
  searchProvidesAnswer?: boolean;
  rememberSearch?(query: string): void;
  /** Null means an attempted lookup did not return usable evidence. Cancellation does not record an outcome. */
  rememberLookup?(lookup: VoiceLookup): void;
  /** Override the timer in tests. Return a function that cancels it. */
  schedule?(callback: () => void, delayMs: number): () => void;
}

const TURN_MS = 15_000;
const SEARCH_MS = 5_000;
const MAX_SEARCH_RESULT = 2_000;
const MAX_QUERY = 256;
const MAX_SENTENCE = 240;
const MAX_ANSWER = 1_200;
const MAX_EVENTS = 1_024;
const SENTENCE_END = /(?:[.!?]+[”’"')\]»]*(?=\s|$)|[。！？]+[”’"')\]»]*)/u;

function scheduleTimeout(callback: () => void, ms: number): () => void {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
}

/** A cancelled caller must not wait on a provider or sink that ignores its signal. */
async function untilAborted<T>(signal: AbortSignal, run: () => T | Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  try {
    const value = await new Promise<T>((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      Promise.resolve(run()).then(resolve, reject);
    });
    signal.throwIfAborted();
    return value;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function plainData(value: string, limit: number): string {
  return value
    .slice(0, limit * 4)
    .replace(/\s+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .trim()
    .slice(0, limit)
    .replace(/\p{Cs}$/u, "")
    .trimEnd();
}

async function lookup(
  query: string,
  search: NonNullable<VoiceRouterDeps["search"]>,
  schedule: NonNullable<VoiceRouterDeps["schedule"]>,
  turnSignal: AbortSignal,
  onSources: () => void,
): Promise<string | null> {
  const timeout = new AbortController();
  const signal = AbortSignal.any([turnSignal, timeout.signal]);
  const stop = schedule(() => timeout.abort(new Error("Voice search timed out")), SEARCH_MS);
  try {
    const result = await untilAborted(signal, () =>
      search(query, signal, () => {
        if (!signal.aborted) onSources();
      }),
    );
    return plainData(result, MAX_SEARCH_RESULT) || null;
  } catch {
    turnSignal.throwIfAborted();
    return null;
  } finally {
    stop();
  }
}

async function pass(
  request: VoiceRouterRequest,
  deps: VoiceRouterDeps,
  turnSignal: AbortSignal,
): Promise<Decision | undefined> {
  turnSignal.throwIfAborted();
  const controller = new AbortController();
  const signal = AbortSignal.any([turnSignal, controller.signal]);
  let iterator: AsyncIterator<VoiceRouterEvent> | undefined;
  let done = false;
  let buffer = "";
  let length = 0;
  let sawText = false;

  async function speak(value: string) {
    const text = value.trim();
    if (!text) return;
    if (text.length > MAX_SENTENCE) throw new Error("Voice router sentence is too long");
    await untilAborted(turnSignal, () => deps.speak(text, turnSignal, "streamed"));
  }

  try {
    const source = deps.stream(request, signal)[Symbol.asyncIterator]();
    iterator = source;
    for (let count = 0; count < MAX_EVENTS; count++) {
      const step = await untilAborted(signal, () => source.next());
      if (step.done) {
        done = true;
        await speak(buffer);
        return;
      }
      const event = step.value;
      switch (event.type) {
        case "delegate":
        case "deepen":
        case "status":
        case "revise":
        case "search":
          if (sawText) throw new Error("Voice router mixed text and a decision");
          return event;
        case "text":
          sawText ||= event.delta.trim().length > 0;
          length += event.delta.length;
          if (length > MAX_ANSWER) throw new Error("Voice router answer is too long");
          buffer += event.delta;
          for (let end = SENTENCE_END.exec(buffer); end; end = SENTENCE_END.exec(buffer)) {
            const boundary = end.index + end[0].length;
            const sentence = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary);
            await speak(sentence);
          }
          if (buffer.trim().length > MAX_SENTENCE) throw new Error("Voice router sentence is too long");
          break;
        default:
          throw new Error("Voice router received an unsupported event");
      }
    }
    throw new Error("Voice router received too many events");
  } finally {
    controller.abort();
    if (!done) {
      // A pending next() can keep return() pending too. Ask the adapter to close without extending the turn.
      void Promise.resolve()
        .then(() => iterator?.return?.())
        .catch(() => undefined);
    }
  }
}

/** Route nonblank final dictation. Reject adapter failures; an unavailable lookup gets an answer-only retry. */
export async function routeVoiceTurn(
  utterance: string,
  deps: VoiceRouterDeps,
  external?: AbortSignal,
  work: VoiceRouterWork = {},
): Promise<void> {
  if (!utterance.trim()) return;
  external?.throwIfAborted();
  const controller = new AbortController();
  const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
  const schedule = deps.schedule ?? scheduleTimeout;
  const stop = schedule(() => controller.abort(new Error("Voice router timed out")), TURN_MS);
  try {
    const speak = (text: string) => untilAborted(signal, () => deps.speak(text, signal, "standalone"));
    const began = performance.now();
    voiceDebug("classify", { search: !!deps.search, working: !!work.working, busy: !!work.busy });
    const decision = await pass({ utterance, allowSearch: !!deps.search, ...work }, deps, signal);
    voiceDebug("classified", { mode: decision?.type ?? "speak", ms: Math.round(performance.now() - began) });
    signal.throwIfAborted();
    if (!decision) return;
    switch (decision.type) {
      case "delegate":
      case "deepen": {
        if (decision.type === "deepen" && !work.recentSearch) throw new Error("No earlier voice search to deepen.");
        if (work.working || work.busy || deps.canDelegate?.() === false)
          throw new Error("The thread is already working.");
        if (/^[!/]/.test(utterance.trimStart())) throw new Error("Voice cannot run commands.");
        if (decision.spoken) await speak(decision.spoken);
        const request =
          decision.type === "deepen" ? `${utterance}\n\nPrevious voice search topic: ${work.recentSearch}` : utterance;
        await untilAborted(signal, () => deps.delegate(request, signal));
        break;
      }
      case "status": {
        if (!work.working || work.busy) throw new Error("No matching voice work is active.");
        const status = await untilAborted(signal, () => deps.status?.(utterance, signal));
        const spoken = status?.trim() || decision.spoken;
        if (spoken) await speak(spoken);
        break;
      }
      case "revise": {
        const revise = deps.revise;
        if (!work.working || work.busy || !revise) throw new Error("No matching voice work can be revised.");
        if (/^[!/]/.test(utterance.trimStart())) throw new Error("Voice cannot run commands.");
        await untilAborted(signal, () => revise(utterance, signal));
        if (decision.spoken) await speak(decision.spoken);
        break;
      }
      case "search": {
        if (!deps.search) throw new Error("Voice router search is not available");
        const query = plainData(decision.query, MAX_QUERY);
        if (!query) throw new Error("Voice router search query is empty");
        const lookupStarted = performance.now();
        let searchFoundSources = false;
        const searchResult = await lookup(query, deps.search, schedule, signal, () => {
          searchFoundSources = true;
        });
        voiceDebug("search-complete", {
          found: searchResult !== null,
          ms: Math.round(performance.now() - lookupStarted),
        });
        signal.throwIfAborted();
        deps.rememberSearch?.(query);
        deps.rememberLookup?.({
          role: "lookup",
          query,
          result: searchResult,
          ...(searchFoundSources ? { foundSources: true } : {}),
        });
        if (deps.searchProvidesAnswer && searchResult && searchResult.length <= MAX_SENTENCE) {
          await speak(searchResult);
          break;
        }
        const next = await pass(
          {
            utterance,
            allowSearch: false,
            searchResult,
            ...(searchFoundSources ? { searchFoundSources } : {}),
            ...work,
          },
          deps,
          signal,
        );
        signal.throwIfAborted();
        if (next?.type === "search") throw new Error("Voice router search is not available after a lookup");
        if (next) throw new Error(`Voice router cannot ${next.type} after a lookup`);
        break;
      }
    }
  } catch (error) {
    controller.abort(error);
    throw error;
  } finally {
    stop();
  }
}
