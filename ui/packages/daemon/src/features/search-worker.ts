/**
 * The worker of one `threads.search` or background index sync (DMN-1188, DMN-2112): opens the persistent SQLite FTS5
 * search index, prunes deleted threads, immediately answers already-fresh threads via FTS5, and incrementally syncs
 * only new or modified threads (at most {@link SCAN_CONCURRENCY} at once), posting each hit as it finds it, then
 * `done`. The kernel terminates it once answered.
 */

import { SCAN_CONCURRENCY, type SearchReply, type SearchRequest, type SearchThread } from "./search.ts";
import {
  fingerprintThread,
  matchThreadTexts,
  parseSearchTerms,
  readThreadTexts,
  SearchIndex,
  type ThreadFingerprint,
} from "./search-index.ts";

const scope = globalThis as unknown as {
  postMessage(message: SearchReply): void;
  addEventListener(type: "message", listener: (event: MessageEvent<SearchRequest>) => void): void;
};

scope.addEventListener("message", async ({ data: { dbPath, needle, threads, syncOnly } }) => {
  const index = new SearchIndex(dbPath);
  try {
    const liveIds = new Set(threads.map((thread) => thread.threadId));
    index.prune(liveIds);
    const stored = index.storedThreads();

    // Fingerprint all threads cheaply (file stats only) to separate fresh vs stale.
    const freshModified = new Map<string, number>();
    const stale: { thread: SearchThread; fp: ThreadFingerprint }[] = [];
    let fpCursor = 0;
    const fpLane = async () => {
      for (let thread = threads[fpCursor++]; thread !== undefined; thread = threads[fpCursor++]) {
        const fp = await fingerprintThread(thread);
        const existing = stored.get(thread.threadId);
        if (existing !== undefined && existing.fingerprint === fp.fingerprint) {
          if (existing.modified !== fp.modified) index.touchModified(thread.threadId, fp.modified);
          freshModified.set(thread.threadId, fp.modified);
        } else {
          stale.push({ thread, fp });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY * 2, Math.max(1, threads.length)) }, fpLane));

    const terms = syncOnly ? [] : parseSearchTerms(needle);

    // 1. Answer all already-indexed threads immediately via SQLite FTS5.
    if (!syncOnly && freshModified.size > 0) {
      for (const hit of index.queryFresh(freshModified, needle, terms)) {
        scope.postMessage({ kind: "hit", hit });
      }
    }

    // 2. Read, match, and persist stale/unindexed threads off the kernel, at most SCAN_CONCURRENCY at once.
    let staleCursor = 0;
    const staleLane = async () => {
      for (let item = stale[staleCursor++]; item !== undefined; item = stale[staleCursor++]) {
        const { thread, fp } = item;
        const texts = await readThreadTexts(fp.jsonlFiles, fp.nativeDb);
        if (!syncOnly) {
          const found = matchThreadTexts(texts, thread.title, thread.workspaceName, needle, terms);
          if (found !== undefined) {
            scope.postMessage({
              kind: "hit",
              hit: { threadId: thread.threadId, snippet: found, modified: fp.modified },
            });
          }
        }
        index.upsertThread(thread, fp.fingerprint, fp.modified, texts);
      }
    };
    await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, Math.max(1, stale.length)) }, staleLane));
  } finally {
    index.close();
  }
  scope.postMessage({ kind: "done" });
});
