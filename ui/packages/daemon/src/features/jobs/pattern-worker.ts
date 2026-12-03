/**
 * The worker of one `LinePattern` (`pattern.ts`): it compiles the pattern it is sent first, then answers each line it
 * is sent with whether the pattern matches it, saying in the shared memory when it started the line and while it is
 * matching it, so the kernel can end it when one line takes too long.
 */

import type { PatternSetup } from "./pattern.ts";

const scope = globalThis as unknown as {
  postMessage(matched: boolean): void;
  onmessage: (event: MessageEvent<PatternSetup | string>) => void;
};

let pattern: RegExp | undefined;
let since: Float64Array<ArrayBufferLike> = new Float64Array(1);
let busy: Int32Array<ArrayBufferLike> = new Int32Array(1);

scope.onmessage = ({ data }) => {
  if (typeof data !== "string") {
    pattern = new RegExp(data.source);
    since = new Float64Array(data.shared, 0, 1);
    busy = new Int32Array(data.shared, 8, 1);
    return;
  }
  since[0] = Date.now();
  Atomics.store(busy, 0, 1);
  const matched = pattern?.test(data) === true;
  Atomics.store(busy, 0, 0);
  scope.postMessage(matched);
};
