// The live events the daemon pushes, as `@omfp/core`'s reducer folds them into `live` and `live_error`.

import { expect, test } from "bun:test";
import { replay } from "@omfp/core";

// spec: PRT-052
test("a session opens, follows its phase and transcript lines, and ends with its readable error", () => {
  const owner = { client: "web", connection: 3 };
  const open = replay([
    { kind: "live_session", owner },
    { kind: "live_phase", phase: "listening" },
    { kind: "live_transcript", role: "user", turn: 1, text: "hi", final: false },
    { kind: "live_transcript", role: "user", turn: 1, text: "hi there", final: true },
    { kind: "live_transcript", role: "user", turn: 1, text: "ignored after final", final: false },
    { kind: "live_transcript", role: "assistant", turn: 1, text: "hello", final: false },
  ]);
  expect(open.live).toEqual({
    owner,
    phase: "listening",
    context_end: 0,
    transcript: [
      { role: "user", turn: 1, text: "hi there", final: true },
      { role: "assistant", turn: 1, text: "hello", final: false },
    ],
  });
  const ended = replay([
    { kind: "live_session", owner },
    { kind: "live_end", error: "live voice failed: x" },
  ]);
  expect(ended.live).toBeNull();
  expect(ended.live_error).toBe("live voice failed: x");
  expect(
    replay([
      { kind: "live_session", owner },
      { kind: "process", state: { state: "stopped" } },
    ]).live,
  ).toBeNull();
  expect(replay([{ kind: "live_phase", phase: "working" }]).live).toBeNull();
});
