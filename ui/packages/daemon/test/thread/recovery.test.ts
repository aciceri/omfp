// pi's automatic compaction and retries in a thread host (AGT-434, AGT-435): on by default, a context overflow is
// compacted and the run goes on, a rate-limited call is retried; with the settings off neither happens. The events
// reach the reducer as notices.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { ThreadInit } from "../../src/contracts.ts";
import type { Host } from "../../src/supervisor.ts";
import { thread } from "../agent-tools/support.ts";
import { AFTER_COMPACTION, AFTER_RETRY, OVERFLOW_ERROR, RATE_LIMIT_ERROR, SUMMARY } from "../fixtures/faux-recovery.ts";
import { PiSandbox, transcript } from "./support.ts";

const SCRIPT = fileURLToPath(new URL("../fixtures/faux-recovery.ts", import.meta.url));

let sandbox: PiSandbox;
const hosts: Host[] = [];

beforeEach(() => {
  sandbox = new PiSandbox();
});

afterEach(() => {
  for (const host of hosts.splice(0)) host.stop();
  sandbox.dispose();
});

/**
 * The init of a thread on the recovery script: pi's knobs small enough for a short conversation to compact and a retry
 * to wait a few milliseconds, or both off.
 */
function init(on: boolean): ThreadInit {
  return {
    ...sandbox.init(SCRIPT),
    compaction: on ? { enabled: true, keepRecentTokens: 1000 } : { enabled: false },
    retry: on ? { enabled: true, baseDelayMs: 10 } : { enabled: false },
  };
}

async function started(on: boolean) {
  const started = await thread(init(on));
  hosts.push(started.host);
  return started;
}

// spec: AGT-434, UI-1244, UI-1243
test("a context overflow is compacted and the run goes on", async () => {
  const agent = await started(true);
  await agent.prompt("story");
  await agent.prompt("story");
  const state = await agent.prompt("go on");
  expect(state.notices.map((notice) => notice.frame.type)).toEqual(["compaction_start", "compaction_end"]);
  const [start, end] = state.notices.map((notice) => notice.frame);
  expect(start).toEqual({ type: "compaction_start", data: { reason: "overflow" } });
  if (end?.type !== "compaction_end") throw new Error("no compaction_end");
  expect(end.data).toMatchObject({ reason: "overflow", aborted: false, willRetry: true });
  expect(end.data.result?.summary).toContain(SUMMARY);
  const { tokensBefore, estimatedTokensAfter } = end.data.result ?? { tokensBefore: 0 };
  expect(estimatedTokensAfter).toBeGreaterThan(0);
  expect(tokensBefore).toBeGreaterThan(estimatedTokensAfter ?? Number.POSITIVE_INFINITY);
  expect(transcript(state).at(-1)).toBe(`assistant: ${AFTER_COMPACTION}`);
  // The overflowed reply stays in the transcript, right before the compaction's notices (the window's quiet note).
  const failed = state.transcript.findIndex(
    ({ message }) => message.role === "assistant" && message.stopReason === "error",
  );
  expect(failed).toBeGreaterThan(0);
  expect(state.notices.map((notice) => notice.position)).toEqual([failed + 1, failed + 1]);
  expect(state.settled).toBe(true);
});

// spec: AGT-435, UI-1075
test("a rate-limited call is retried, then answers", async () => {
  const agent = await started(true);
  const state = await agent.prompt("flaky");
  expect(state.notices.map((notice) => notice.frame)).toEqual([
    {
      type: "auto_retry_start",
      data: { attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: RATE_LIMIT_ERROR },
    },
    { type: "auto_retry_end", data: { success: true, attempt: 1 } },
  ]);
  expect(transcript(state).at(-1)).toBe(`assistant: ${AFTER_RETRY}`);
});

// spec: AGT-434, AGT-435
test("with agents.compaction and agents.retry off, a failed call stays failed", async () => {
  const agent = await started(false);
  const flaky = await agent.prompt("flaky");
  expect(flaky.notices).toEqual([]);
  expect(flaky.transcript.at(-1)?.message).toMatchObject({ stopReason: "error", errorMessage: RATE_LIMIT_ERROR });
  await agent.prompt("story");
  await agent.prompt("story");
  const overflow = await agent.prompt("go on");
  expect(overflow.notices).toEqual([]);
  expect(overflow.transcript.at(-1)?.message).toMatchObject({ stopReason: "error", errorMessage: OVERFLOW_ERROR });
});
