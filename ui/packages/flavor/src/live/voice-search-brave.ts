// Opt-in direct Brave Web Search for the voice router; returns untrusted data (DMN-1629).

const ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
const MAX_QUERY_CHARS = 400;
const MAX_QUERY_BYTES = 1_024;
const MAX_BODY_BYTES = 64 * 1_024;
const MAX_RESULTS = 3;

/** A credential source or a pending body read must not keep an interrupted voice turn waiting. */
async function abortable<T>(signal: AbortSignal, run: () => T | Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const task = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return run();
    });
    const value = await Promise.race([aborted.promise, task]);
    signal.throwIfAborted();
    return value;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function readJson(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await abortable(signal, () => reader.read());
      if (done) return JSON.parse(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) throw new Error("Response too large");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function excerpt(value: unknown, limit: number): string {
  return typeof value === "string"
    ? value
        .replace(/[\s\p{Cc}\p{Cf}]+/gu, " ")
        .trim()
        .slice(0, limit)
        .replace(/\p{Cs}$/u, "")
        .trimEnd()
    : "";
}

/** Looks up one public query with an explicit token. Pass the result through the router's answer-only pass. */
export function braveVoiceSearch(
  apiKey: () => string | Promise<string>,
): (query: string, signal: AbortSignal) => Promise<string> {
  return async (query, signal) => {
    try {
      signal.throwIfAborted();
      if (query.length > MAX_QUERY_CHARS) throw new Error("Query too long");
      const q = query.trim();
      if (!q || new TextEncoder().encode(q).byteLength > MAX_QUERY_BYTES) throw new Error("Invalid query");

      const token = await abortable(signal, apiKey);
      if (!token || token.length > 512 || /[^\x21-\x7e]/u.test(token)) throw new Error("Invalid token");
      const url = new URL(ENDPOINT);
      url.search = new URLSearchParams({ q, count: String(MAX_RESULTS), text_decorations: "false" }).toString();
      const response = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json", "X-Subscription-Token": token },
        credentials: "omit",
        redirect: "error",
        signal,
      });
      if (!response.ok || !response.body) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error("Invalid response");
      }
      const payload = await readJson(response.body, signal);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid response");
      const web = field(payload, "web");
      if (web === undefined) return "";
      const results = field(web, "results");
      if (!Array.isArray(results)) throw new Error("Invalid results");
      const excerpts = [];
      for (const result of results.slice(0, MAX_RESULTS)) {
        const title = excerpt(field(result, "title"), 120);
        const snippet = excerpt(field(result, "description"), 240);
        if (title || snippet) excerpts.push({ title, snippet });
      }
      return excerpts.length ? JSON.stringify(excerpts) : "";
    } catch {
      // Do not surface the query, token, body, underlying errors, or an arbitrary abort reason.
      if (signal.aborted) throw new DOMException("Brave voice search cancelled.", "AbortError");
      throw new Error("Brave voice search failed.");
    }
  };
}
