// Conversation search off the kernel (DMN-1188): a linear snippet matcher, bounded queries, the kernel answering
// other calls while a search worker reads, and a newer search of the same caller cancelling the older one.

import { afterEach, expect, test } from "bun:test";
import { CallError } from "../../../client/src/index.ts";
import { snippet } from "../../src/features/search.ts";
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
