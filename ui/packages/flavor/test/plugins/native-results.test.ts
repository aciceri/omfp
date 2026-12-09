import { expect, test } from "bun:test";
import { NativeResults } from "../../src/live/native-results.ts";

// spec: DMN-1615
test("returns the entire trusted final text within the default byte budget", () => {
  const results = new NativeResults();
  const id = results.start();
  expect(results.check(id)).toEqual({ state: "pending" });

  const text = "😀".repeat(2048);
  expect(results.complete(id, text)).toEqual({ state: "ready", text, nextIndex: null });
  expect(results.check(id)).toEqual({ state: "ready", text, nextIndex: null });
  expect(results.check(id, 1)).toEqual({ state: "invalid_index" });

  const empty = results.start();
  expect(results.complete(empty, "")).toEqual({ state: "ready", text: "", nextIndex: null });
});

// spec: DMN-1615
test("checks each UTF-8 bounded chunk by index without losing or altering text", () => {
  const results = new NativeResults({ chunkBytes: 4 });
  const id = results.start();
  const chunks = ["\uFEFFa", "😀", "é", "中\n", "e\u0301"];
  const text = chunks.join("");
  let page = results.complete(id, text);
  let reconstructed = "";
  for (const [index, chunk] of chunks.entries()) {
    const nextIndex = index + 1 < chunks.length ? index + 1 : null;
    expect(page).toEqual({ state: "ready", text: chunk, nextIndex });
    if (page.state !== "ready") throw new Error("expected a chunk");
    expect(new TextEncoder().encode(page.text).length).toBeLessThanOrEqual(4);
    expect(page.text).not.toContain("\uFFFD");
    reconstructed += page.text;
    if (page.nextIndex !== null) page = results.check(id, page.nextIndex);
  }
  expect(reconstructed).toBe(text);
  expect(results.check(id, 1)).toEqual({ state: "ready", text: "😀", nextIndex: 2 });
  for (const index of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, chunks.length]) {
    expect(results.check(id, index)).toEqual({ state: "invalid_index" });
  }
});

// spec: DMN-1615
test("rejects results exceeding the total retained byte limit without evicting earlier jobs", () => {
  const results = new NativeResults({ chunkBytes: 4, maxBytes: 8 });
  const first = results.start();
  const second = results.start();
  const third = results.start();
  expect(results.complete(first, "1234😀")).toEqual({ state: "ready", text: "1234", nextIndex: 1 });
  expect(results.complete(second, "a")).toEqual({ state: "capacity_exceeded" });
  expect(results.check(second)).toEqual({ state: "capacity_exceeded" });
  expect(results.check(first, 1)).toEqual({ state: "ready", text: "😀", nextIndex: null });
  expect(results.release(first)).toBe(true);
  expect(results.complete(third, "éééé")).toEqual({ state: "ready", text: "éé", nextIndex: 1 });
  expect(results.check(first)).toEqual({ state: "not_found" });
});

// spec: DMN-1615
test("bounds pending and completed jobs, releases slots, and keeps IDs session scoped", () => {
  const results = new NativeResults({ maxJobs: 1 });
  const first = results.start();
  expect(() => results.start()).toThrow("job limit");
  results.complete(first, "private final text");
  expect(() => results.start()).toThrow("job limit");
  const otherSession = new NativeResults({ maxJobs: 1 });
  otherSession.start();
  expect(otherSession.check(first)).toEqual({ state: "not_found" });
  expect(otherSession.release(first)).toBe(false);

  expect(results.release(first)).toBe(true);
  const second = results.start();
  expect(second).not.toBe(first);
  expect(() => results.complete(first, "stale result")).toThrow("not found");
  expect(results.check(second)).toEqual({ state: "pending" });
  results.close();
  expect(results.check(second)).toEqual({ state: "not_found" });
  expect(() => results.start()).toThrow("closed");
});

// spec: DMN-1615
test("refuses malformed Unicode rather than silently normalizing it or exposing a partial result", () => {
  const results = new NativeResults({ chunkBytes: 4 });
  const id = results.start();
  expect(results.complete(id, "1234\ud800")).toEqual({ state: "invalid_text" });
  expect(results.check(id)).toEqual({ state: "invalid_text" });
  expect(() => results.complete(id, "replacement")).toThrow("settled");
});

// spec: DMN-1615
test("requires finite safe integer limits and permits any Unicode code point in a chunk", () => {
  expect(() => new NativeResults({ chunkBytes: 3 })).toThrow(RangeError);
  expect(() => new NativeResults({ maxJobs: 0 })).toThrow(RangeError);
  expect(() => new NativeResults({ maxBytes: -1 })).toThrow(RangeError);
  expect(() => new NativeResults({ maxBytes: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  expect(() => new NativeResults({ chunkBytes: 4.5 })).toThrow(RangeError);
});
