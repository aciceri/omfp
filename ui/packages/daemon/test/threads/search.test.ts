// Conversation search off the kernel (DMN-1188): a linear snippet matcher, bounded queries, the kernel answering
// other calls while a search worker reads, and a newer search of the same caller cancelling the older one.

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CallError } from "../../../client/src/index.ts";
import { snippet } from "../../src/features/search.ts";
import { INDEX_FILENAME, parseSearchTerms, SearchIndex } from "../../src/features/search-index.ts";
import { createJournal, openJournal } from "../../src/native/journal.ts";
import { cleanup, client, messageEntry, started, workspaceIds, writeSession } from "./support.ts";

afterEach(cleanup);

/** The error code a call failed with. */
async function failure(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    if (error instanceof CallError && error.failure.kind === "daemon") return error.failure.error.code;
    throw error;
  }
  throw new Error("the call succeeded");
}

// spec: DMN-1188
test("a snippet is found in linear time and cut around the match by characters", () => {
  const text = "a".repeat(4_000_000);
  const begun = performance.now();
  expect(snippet(text, `${"a".repeat(999)}b`)).toBeUndefined();
  expect(snippet(text, "b".repeat(1_000))).toBeUndefined();
  expect(performance.now() - begun).toBeLessThan(1_000);

  // Characters lowercasing to more units (`İ`) and surrogate pairs keep the match and its context in place.
  expect(snippet("İİ Found HERE", "here")).toBe("İİ Found HERE");
  const astral = "😀".repeat(40);
  expect(snippet(`${astral} needle ${astral}`, "needle")).toBe(`…${"😀".repeat(29)} needle ${"😀".repeat(40)}`);
  expect(snippet(`${"x".repeat(40)}\n\n NEEDLE\t${"y".repeat(70)}`, "needle")).toBe(
    `…${"x".repeat(27)} NEEDLE ${"y".repeat(59)}…`,
  );
});

// spec: DMN-1188
test("a long query that matches nothing answers quickly; a longer one is bad_request", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  if (workspaceId === undefined) throw new Error("no workspace");
  const thread = await user.call("threads.create", { workspace: { id: workspaceId }, title: "long" });
  writeSession(kernel.threads.require(thread.id).sessionDir, "2026-01-01_l.jsonl", "l", [
    messageEntry("u1", null, { role: "user", content: "z".repeat(2_000_000) }),
  ]);
  const begun = performance.now();
  expect((await user.call("threads.search", { query: `${"z".repeat(999)}q` })).results).toEqual([]);
  expect(performance.now() - begun).toBeLessThan(5_000);
  expect((await user.call("threads.search", { query: ` ${"Z".repeat(1_000)} ` })).results).toEqual([
    { threadId: thread.id, snippet: `${"z".repeat(1_060)}…` },
  ]);
  expect(await failure(user.call("threads.search", { query: "z".repeat(1_001) }))).toBe("bad_request");
});

// spec: DMN-1188
test("the kernel answers while a search reads; a newer search of the same caller cancels the older one", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const other = client(daemon, "other");
  const [workspaceId] = await workspaceIds(user);
  if (workspaceId === undefined) throw new Error("no workspace");
  const big = await user.call("threads.create", { workspace: { id: workspaceId }, title: "big" });
  const small = await user.call("threads.create", { workspace: { id: workspaceId }, title: "small" });
  const filler = "lorem ipsum ".repeat(1_000);
  writeSession(
    kernel.threads.require(big.id).sessionDir,
    "2026-01-01_b.jsonl",
    "b",
    Array.from({ length: 4_000 }, (_, index) =>
      messageEntry(`m${index}`, index === 0 ? null : `m${index - 1}`, { role: "user", content: filler }),
    ),
  );
  writeSession(kernel.threads.require(small.id).sessionDir, "2026-01-01_s.jsonl", "s", [
    messageEntry("u1", null, { role: "user", content: "the needle is here" }),
  ]);

  let answered = false;
  const older = user.call("threads.search", { query: "nothing like it" }).finally(() => {
    answered = true;
  });
  const elsewhere = other.call("threads.search", { query: "needle" });
  await workspaceIds(user);
  expect(answered).toBe(false);
  const newer = user.call("threads.search", { query: "Needle" });
  expect(await failure(older)).toBe("conflict");
  expect((await newer).results).toEqual([{ threadId: small.id, snippet: "the needle is here" }]);
  // Another caller's search is not cancelled.
  expect((await elsewhere).results).toEqual([{ threadId: small.id, snippet: "the needle is here" }]);
});

// spec: DMN-076, DMN-2112
test("replayed text is indexed once per thread and the first snippet survives a fresh lookup", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  if (workspaceId === undefined) throw new Error("no workspace");
  const first = "First comet";
  const second = "Second comet";
  const owners = [];
  for (const title of ["one", "two"]) {
    const thread = await user.call("threads.create", { workspace: { id: workspaceId }, title });
    const owner = { sessionDir: kernel.threads.require(thread.id).sessionDir, threadId: thread.id, revision: "rev-1" };
    owners.push(thread.id);
    writeSession(owner.sessionDir, "2026-01-01_p.jsonl", "p", [
      messageEntry("u1", null, { role: "user", content: first }),
      messageEntry("u2", "u1", { role: "user", content: second }),
      messageEntry("u3", "u2", { role: "user", content: first }),
    ]);
    createJournal(owner);
    using journal = openJournal(owner);
    await journal.run("native-session-1", async () => {
      for (const text of [second, first, "First COMET", "Telescope", "Telescope"]) {
        journal.note({
          kind: "pi",
          event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } },
        });
      }
    });
  }
  // A short infix can be the only message match, even when the longer term is in metadata.
  for (const query of ["et telescope", "et telescope", "et op", "comet", "comet telescope"]) {
    const { results } = await user.call("threads.search", { query });
    expect(results.map((hit) => hit.threadId).sort()).toEqual([...owners].sort());
    expect(results.map((hit) => hit.snippet)).toEqual([first, first]);
  }
  const [one] = owners;
  if (one === undefined) throw new Error("missing first indexed thread");
  expect((await user.call("threads.search", { query: "one et" })).results).toEqual([{ threadId: one, snippet: first }]);
  expect((await user.call("threads.search", { query: "two zz" })).results).toEqual([]);
  using db = new Database(join(kernel.paths.dataDir, INDEX_FILENAME), { readonly: true, strict: true });
  const indexed = db.query<{ text: string }, [string]>(
    "SELECT text FROM indexed_messages WHERE thread_id = ? ORDER BY seq",
  );
  for (const id of owners) {
    expect(indexed.all(id).map((row) => row.text)).toEqual([first, second, "First COMET", "Telescope"]);
  }
});

// spec: DMN-1188, DMN-2112
test("the worker can send each fresh hit before checking the next short-infix candidate", async () => {
  const { kernel } = await started();
  const index = new SearchIndex(join(kernel.paths.dataDir, "incremental.sqlite"));
  const visited: string[] = [];
  class Candidates extends Map<string, number> {
    override get(id: string): number | undefined {
      visited.push(id);
      return super.get(id);
    }
  }
  const fresh = new Candidates();
  try {
    for (const threadId of ["first", "second"]) {
      const thread = { threadId, sessionDir: kernel.paths.dataDir, title: "", workspaceName: "", updatedAt: 1 };
      index.upsertThread(thread, "version", 1, ["First comet", "Telescope"]);
      fresh.set(threadId, 1);
    }
    const hits = index.queryFresh(fresh, "et op", ["et", "op"])[Symbol.iterator]();
    expect(hits.next().value).toEqual({ threadId: "first", snippet: "First comet", modified: 1 });
    expect(visited).toEqual(["first"]);
    expect(hits.next().value).toEqual({ threadId: "second", snippet: "First comet", modified: 1 });
    expect(hits.next().done).toBe(true);
  } finally {
    index.close();
  }
});

// spec: DMN-076, DMN-2112
test("reopening a v2 index preserves hits across repeated, compact and repeated rows again", async () => {
  const { kernel } = await started();
  const path = join(kernel.paths.dataDir, "compat.sqlite");
  const thread = {
    threadId: "legacy",
    sessionDir: kernel.paths.dataDir,
    title: "new",
    workspaceName: "test",
    updatedAt: 1,
  };
  const fresh = new Map([[thread.threadId, 1]]);
  const copies = ["First comet", "First comet", "Telescope"];
  for (const [revision, rows] of [copies, ["First comet", "Telescope"], copies].entries()) {
    const index = new SearchIndex(path);
    try {
      index.upsertThread(thread, String(revision), 1, rows);
    } finally {
      index.close();
    }
    const reopened = new SearchIndex(path);
    try {
      for (const query of ["comet", "et telescope", "et op", "et new"]) {
        expect([...reopened.queryFresh(fresh, query, parseSearchTerms(query))]).toEqual([
          { threadId: thread.threadId, snippet: "First comet", modified: 1 },
        ]);
      }
      expect([...reopened.queryFresh(fresh, "ne ew", ["ne", "ew"])]).toEqual([]);
      expect([...reopened.queryFresh(new Map([["other", 1]]), "et op", ["et", "op"])]).toEqual([]);
    } finally {
      reopened.close();
    }
  }
});

// spec: DMN-2112
test("persistent SQLite FTS5 index searches native journals and Pi sessions, supports multi-term full-text queries, and prunes deleted threads", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  if (workspaceId === undefined) throw new Error("no workspace");
  const workspaceName = kernel.workspaces.require(workspaceId).name;

  // 1. Native journal thread (Codex/Claude/Antigravity format in native.sqlite).
  const nativeThread = await user.call("threads.create", { workspace: { id: workspaceId }, title: "Deploy audit" });
  const nativeOwner = {
    sessionDir: kernel.threads.require(nativeThread.id).sessionDir,
    threadId: nativeThread.id,
    revision: "rev-1",
  };
  createJournal(nativeOwner);
  {
    using journal = openJournal(nativeOwner);
    await journal.run("native-session-1", async () => {
      journal.note({
        kind: "pi",
        event: { type: "message_end", message: { role: "user", content: "Check the rollback plan for canary" } },
      });
      journal.note({
        kind: "pi",
        event: {
          type: "message_end",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "hidden-secret-token" },
              { type: "text", text: "Verified Kubernetes ingress and Résumé export." },
            ],
          },
        },
      });
      journal.note({
        kind: "pi",
        event: {
          type: "message_end",
          message: { role: "toolResult", content: [{ type: "text", text: "tool-only-secret" }] },
        },
      });
    });
  }

  // 2. Pi JSONL thread with terms split across messages.
  const piThread = await user.call("threads.create", { workspace: { id: workspaceId }, title: "Checkout notes" });
  writeSession(kernel.threads.require(piThread.id).sessionDir, "2026-01-01_p.jsonl", "p", [
    messageEntry("u1", null, { role: "user", content: "Investigating intermittent payment timeout" }),
    messageEntry("a1", "u1", {
      role: "assistant",
      content: [{ type: "text", text: "Found retry backoff bug in worker" }],
    }),
  ]);

  // 3. Thread with only a matching title (no conversation messages) must not match threads.search (DMN-076).
  const titleOnly = await user.call("threads.create", { workspace: { id: workspaceId }, title: "rollback canary" });

  // Native journal user + assistant text is indexed; thinking and toolResult are excluded.
  expect((await user.call("threads.search", { query: "rollback" })).results).toEqual([
    { threadId: nativeThread.id, snippet: "Check the rollback plan for canary" },
  ]);
  expect((await user.call("threads.search", { query: "hidden-secret-token" })).results).toEqual([]);
  expect((await user.call("threads.search", { query: "tool-only-secret" })).results).toEqual([]);
  expect((await user.call("threads.search", { query: "resume export" })).results.map((r) => r.threadId)).toEqual([
    nativeThread.id,
  ]);

  // Multi-term full-text queries match across separate messages and across title/workspace + message body.
  expect((await user.call("threads.search", { query: "payment backoff" })).results.map((r) => r.threadId)).toEqual([
    piThread.id,
  ]);
  expect(
    (await user.call("threads.search", { query: `${workspaceName} kubernetes` })).results.map((r) => r.threadId),
  ).toEqual([nativeThread.id]);
  expect((await user.call("threads.search", { query: "audit ingress" })).results.map((r) => r.threadId)).toEqual([
    nativeThread.id,
  ]);
  expect((await user.call("threads.search", { query: "rollback canary" })).results.map((r) => r.threadId)).toEqual([
    nativeThread.id,
  ]);
  expect(titleOnly.id).not.toBe(nativeThread.id);

  // Persistent index file exists in dataDir and prunes deleted threads.
  const indexFile = join(kernel.paths.dataDir, INDEX_FILENAME);
  expect(existsSync(indexFile)).toBe(true);
  await user.call("threads.delete", { threadId: piThread.id });
  expect((await user.call("threads.search", { query: "backoff" })).results).toEqual([]);
  {
    using db = new Database(indexFile, { readonly: true, strict: true });
    const rows = db.query<{ thread_id: string }, []>("SELECT thread_id FROM indexed_threads").all();
    expect(rows.map((r) => r.thread_id)).not.toContain(piThread.id);
    expect(rows.map((r) => r.thread_id)).toContain(nativeThread.id);
  }

  // Corrupt index file is rebuilt automatically on next search.
  writeFileSync(indexFile, "not a sqlite database");
  expect((await user.call("threads.search", { query: "Kubernetes" })).results.map((r) => r.threadId)).toEqual([
    nativeThread.id,
  ]);
});
