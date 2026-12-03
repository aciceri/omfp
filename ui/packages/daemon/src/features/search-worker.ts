/**
 * The worker of one `threads.search` (DMN-1188): reads the session files of the threads it is sent, at most
 * {@link SCAN_CONCURRENCY} threads at once, posting each thread whose conversation contains the needle as it finds it,
 * then `done`. The kernel ends it once it answered.
 */

import { SCAN_CONCURRENCY, type SearchReply, type SearchRequest, searchThread } from "./search.ts";

const scope = globalThis as unknown as {
  postMessage(message: SearchReply): void;
  addEventListener(type: "message", listener: (event: MessageEvent<SearchRequest>) => void): void;
};

scope.addEventListener("message", async ({ data: { needle, threads } }) => {
  let next = 0;
  const lane = async () => {
    for (let thread = threads[next++]; thread !== undefined; thread = threads[next++]) {
      const hit = await searchThread(thread, needle);
      if (hit !== undefined) scope.postMessage({ kind: "hit", hit });
    }
  };
  await Promise.all(Array.from({ length: SCAN_CONCURRENCY }, lane));
  scope.postMessage({ kind: "done" });
});
