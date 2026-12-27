/**
 * The worker of one `LinePattern` (`pattern.ts`): it compiles the pattern it is sent first, then answers each line it
 * is sent with whether the pattern matches it, saying in the shared memory when it started the line and while it is
 * matching it, so the kernel can end it when one line takes too long. The worker checks its own result too.
 * A busy kernel may not get a chance to check the timer before the line finishes.
 */

import type { LineMatch, PatternSetup } from "./pattern.ts";

const scope = globalThis as unknown as {
  postMessage(matched: LineMatch): void;
  onmessage: ((event: MessageEvent<PatternSetup | string>) => void) | null;
};

let pattern: RegExp | undefined;
let deadlineMs = 0;
let since: Float64Array<ArrayBufferLike> = new Float64Array(1);
let busy: Int32Array<ArrayBufferLike> = new Int32Array(1);

scope.onmessage = ({ data }) => {
  if (typeof data !== "string") {
    pattern = new RegExp(data.source);
    deadlineMs = data.deadlineMs;
    since = new Float64Array(data.shared, 0, 1);
    busy = new Int32Array(data.shared, 8, 1);
    return;
  }
  const started = Date.now();
  since[0] = started;
  Atomics.store(busy, 0, 1);
  const matched = pattern?.test(data) === true;
  const late = Date.now() - started >= deadlineMs;
  Atomics.store(busy, 0, 0);
  if (late) scope.onmessage = null;
  scope.postMessage(late ? "slow" : matched);
};
