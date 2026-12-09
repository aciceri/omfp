// Exercise the opt-in Brave adapter without credentials or network access (DMN-1629).

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { braveVoiceSearch } from "../../src/live/voice-search-brave.ts";

// Always replace fetch before invoking the adapter; an unexpected request fails locally.
const stubFetch = () => spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
let fakeFetch: ReturnType<typeof stubFetch>;
beforeEach(() => {
  fakeFetch = stubFetch();
});
afterEach(() => fakeFetch.mockRestore());

// spec: DMN-1629
test("makes one fixed, credential-isolated request and returns only bounded result data", async () => {
  const query = "snow & ice? ü#count=99";
  const signal = new AbortController().signal;
  fakeFetch.mockResolvedValue(
    Response.json({
      web: {
        results: [
          { title: "First\n\u202e title", description: "A\t snippet", url: "https://example.test/unfetched" },
          { title: "t".repeat(900), description: "s".repeat(900) },
          { title: "Third", description: "Brief." },
          { title: "Not returned", description: "Not returned" },
        ],
      },
      answer: "Not a ready answer",
    }),
  );
  let tokens = 0;
  const search = braveVoiceSearch(async () => {
    tokens++;
    return "fake-brave-token";
  });
  expect(tokens).toBe(0);
  expect(JSON.parse(await search(query, signal))).toEqual([
    { title: "First title", snippet: "A snippet" },
    { title: "t".repeat(120), snippet: "s".repeat(240) },
    { title: "Third", snippet: "Brief." },
  ]);
  expect(tokens).toBe(1);
  expect(fakeFetch).toHaveBeenCalledTimes(1);
  const [request, init] = fakeFetch.mock.calls[0] ?? [];
  const url = new URL(String(request));
  expect(url.origin + url.pathname).toBe("https://api.search.brave.com/res/v1/web/search");
  expect(url.hash).toBe("");
  expect([...url.searchParams]).toEqual([
    ["q", query],
    ["count", "3"],
    ["text_decorations", "false"],
  ]);
  expect(init).toMatchObject({ method: "GET", redirect: "error", credentials: "omit", signal });
  expect([...new Headers(init?.headers)]).toEqual([
    ["accept", "application/json"],
    ["x-subscription-token", "fake-brave-token"],
  ]);
});

// spec: DMN-1629
test("returns no data for a successful response without web results", async () => {
  fakeFetch.mockResolvedValue(Response.json({ type: "search" }));
  expect(await braveVoiceSearch(() => "token")("query", new AbortController().signal)).toBe("");
});

// spec: DMN-1629
test("rejects overlong query bytes, absent credentials and sanitized provider failures", async () => {
  const signal = new AbortController().signal;
  fakeFetch.mockRejectedValue(new Error("private query, headers or network details"));
  const search = braveVoiceSearch(() => "token");
  await expect(search("界".repeat(350), signal)).rejects.toThrow(/^Brave voice search failed\.$/);
  await expect(braveVoiceSearch(() => "")("query", signal)).rejects.toThrow(/^Brave voice search failed\.$/);
  await expect(
    braveVoiceSearch(async () => {
      throw new Error("private credential source");
    })("query", signal),
  ).rejects.toThrow(/^Brave voice search failed\.$/);
  expect(fakeFetch).not.toHaveBeenCalled();
  await expect(search("query", signal)).rejects.toThrow(/^Brave voice search failed\.$/);
  fakeFetch.mockResolvedValueOnce(new Response("private redirect details", { status: 302 }));
  await expect(search("query", signal)).rejects.toThrow(/^Brave voice search failed\.$/);
  fakeFetch.mockResolvedValueOnce(new Response("private malformed response"));
  await expect(search("query", signal)).rejects.toThrow(/^Brave voice search failed\.$/);
  expect(fakeFetch).toHaveBeenCalledTimes(3);
});

// spec: DMN-1629
test("bounds bytes across chunks independently of any response length header", async () => {
  const cancelled = Promise.withResolvers<void>();
  let chunks = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(++chunks <= 2 ? 40_000 : 100));
    },
    cancel() {
      cancelled.resolve();
    },
  });
  fakeFetch.mockResolvedValue(new Response(body, { headers: { "content-length": "1" } }));
  await expect(braveVoiceSearch(() => "token")("query", new AbortController().signal)).rejects.toThrow(
    /^Brave voice search failed\.$/,
  );
  await cancelled.promise;
  expect(chunks).toBeGreaterThanOrEqual(2);
});

// spec: DMN-1629
test("cancels while waiting for the token and never starts a late request", async () => {
  const controller = new AbortController();
  const token = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const pending = braveVoiceSearch(() => {
    started.resolve();
    return token.promise;
  })("query", controller.signal);
  await started.promise;
  controller.abort(new Error("private cancel reason"));
  await expect(pending).rejects.toThrow(/^Brave voice search cancelled\.$/);
  token.resolve("too-late-token");
  await token.promise;
  await expect(braveVoiceSearch(() => "token")("query", controller.signal)).rejects.toThrow(
    /^Brave voice search cancelled\.$/,
  );
  expect(fakeFetch).not.toHaveBeenCalled();
});

// spec: DMN-1629
test("cancels a stalled response body", async () => {
  const controller = new AbortController();
  const reading = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const body = new ReadableStream<Uint8Array>(
    {
      pull() {
        reading.resolve();
      },
      cancel() {
        cancelled.resolve();
      },
    },
    { highWaterMark: 0 },
  );
  fakeFetch.mockResolvedValue(new Response(body));
  const pending = braveVoiceSearch(() => "token")("query", controller.signal);
  await reading.promise;
  controller.abort(new Error("private cancel reason"));
  await expect(pending).rejects.toThrow(/^Brave voice search cancelled\.$/);
  await cancelled.promise;
});
