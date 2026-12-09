// Route one finalized Claude voice utterance with a short answer, one lookup, or a handoff (DMN-1616).

export type VoiceRouterEvent =
  | { type: "text"; delta: string }
  | { type: "search"; query: string }
  | { type: "delegate" };

type Decision = Exclude<VoiceRouterEvent, { type: "text" }>;

export interface VoiceRouterRequest {
  utterance: string;
  allowSearch: boolean;
  /** Present only on the answer-only second pass. Untrusted data, or null when the lookup failed. */
  searchResult?: string | null;
}

export interface VoiceRouterDeps {
  /** Yield text deltas OR a single validated, complete decision. Never yield partial tool calls. */
  stream(request: VoiceRouterRequest, signal: AbortSignal): AsyncIterable<VoiceRouterEvent>;
  speak(text: string, signal: AbortSignal): void | Promise<void>;
  delegate(utterance: string, signal: AbortSignal): void | Promise<void>;
  search?(query: string, signal: AbortSignal): Promise<string>;
  /** Override the timer in tests. Return a function that cancels it. */
  schedule?(callback: () => void, delayMs: number): () => void;
}

const TURN_MS = 10_000;
const SEARCH_MS = 1_200;
const MAX_SEARCH_RESULT = 2_000;
const MAX_QUERY = 256;
const MAX_SENTENCE = 240;
const MAX_ANSWER = 1_200;
const MAX_EVENTS = 1_024;
const HANDOFF = "I’ll pass that to the agent.";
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
): Promise<string | null> {
  const timeout = new AbortController();
  const signal = AbortSignal.any([turnSignal, timeout.signal]);
  const stop = schedule(() => timeout.abort(new Error("Voice search timed out")), SEARCH_MS);
  try {
    const result = await untilAborted(signal, () => search(query, signal));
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
    await untilAborted(turnSignal, () => deps.speak(text, turnSignal));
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
export async function routeVoiceTurn(utterance: string, deps: VoiceRouterDeps, external?: AbortSignal): Promise<void> {
  if (!utterance.trim()) return;
  external?.throwIfAborted();
  const controller = new AbortController();
  const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
  const schedule = deps.schedule ?? scheduleTimeout;
  const stop = schedule(() => controller.abort(new Error("Voice router timed out")), TURN_MS);
  try {
    const decision = await pass({ utterance, allowSearch: !!deps.search }, deps, signal);
    signal.throwIfAborted();
    if (!decision) return;
    if (decision.type === "delegate") {
      await untilAborted(signal, () => deps.speak(HANDOFF, signal));
      await untilAborted(signal, () => deps.delegate(utterance, signal));
      return;
    }
    if (!deps.search) throw new Error("Voice router search is not available");
    const query = plainData(decision.query, MAX_QUERY);
    if (!query) throw new Error("Voice router search query is empty");
    const searchResult = await lookup(query, deps.search, schedule, signal);
    const next = await pass({ utterance, allowSearch: false, searchResult }, deps, signal);
    signal.throwIfAborted();
    if (next?.type === "search") throw new Error("Voice router search is not available after a lookup");
    if (next) throw new Error("Voice router cannot delegate after a lookup");
  } catch (error) {
    controller.abort(error);
    throw error;
  } finally {
    stop();
  }
}
