// An agent's job-output pattern matched in its own worker (`jobs/pattern.ts`): lines are answered in order, and a
// line the pattern backtracks on without end gives the pattern up after its deadline while the kernel's event loop
// keeps running.

import { expect, test } from "bun:test";
import { LinePattern, type PatternSetup } from "../../src/features/jobs/pattern.ts";

// spec: AGT-460, AGT-462
test("the matcher reports a late result even when the kernel could not check its timer", async () => {
  // There is no timer here. Wait for the worker itself to finish the line.
  const worker = new Worker(new URL("../../src/features/jobs/pattern-worker.ts", import.meta.url));
  try {
    const answer = Promise.withResolvers<unknown>();
    worker.onmessage = ({ data }: MessageEvent<unknown>) => answer.resolve(data);
    worker.onerror = () => answer.reject(new Error("The pattern worker failed before answering the line."));
    worker.postMessage({ source: "^(a+)+$", shared: new SharedArrayBuffer(16), deadlineMs: 20 } satisfies PatternSetup);
    worker.postMessage(`${"a".repeat(40)}!`);
    expect(await answer.promise).toBe("slow");
  } finally {
    worker.terminate();
  }
});

// spec: AGT-462
test("lines are answered in order; a line over the deadline gives the pattern up without blocking the loop", async () => {
  const pattern = new LinePattern("^(a+)+$", 100);
  try {
    expect(await Promise.all(["aaa", "b", "aa"].map((line) => pattern.test(line)))).toEqual([true, false, true]);
    // Real time: the worker runs on its own thread against the wall clock; the ticks show this loop kept turning.
    let ticks = 0;
    const ticking = setInterval(() => ticks++, 5);
    const started = Date.now();
    const answers = await Promise.all(["a", `${"a".repeat(40)}!`, "aa"].map((line) => pattern.test(line)));
    clearInterval(ticking);
    // The line before is answered; the slow one and those waiting behind it are given up with the pattern.
    expect(answers).toEqual([true, "slow", "slow"]);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(ticks).toBeGreaterThan(5);
    expect(pattern.slow).toBe(true);
    expect(await pattern.test("a")).toBe("slow");
  } finally {
    pattern.close();
  }
});

test("closing answers the lines still waiting with no match", async () => {
  const pattern = new LinePattern("^(a+)+$", 60_000);
  const waiting = pattern.test(`${"a".repeat(40)}!`);
  pattern.close();
  expect(await waiting).toBe(false);
  expect(pattern.slow).toBe(false);
  expect(await pattern.test("aaa")).toBe(false);
});
