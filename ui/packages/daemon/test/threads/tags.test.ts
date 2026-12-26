// The user's tags on threads (`threads.tag`) through the kernel with the fake hosts: a temporary directory, port 0.

import { afterEach, expect, test } from "bun:test";
import { INDEX_TOPIC } from "@omfp/protocol";
import { CallError, type Client } from "../../../client/src/index.ts";
import { until } from "../kernel/support.ts";
import { cleanup, client, started, workspaceIds } from "./support.ts";

afterEach(cleanup);

async function failure(call: Promise<unknown>): Promise<string> {
  const error: unknown = await call.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (error instanceof CallError && error.failure.kind === "daemon") return error.failure.error.code;
  throw new Error(`no daemon error: ${String(error)}`);
}
async function twoThreads(user: Client) {
  const [id] = await workspaceIds(user);
  if (id === undefined) throw new Error("no workspace");
  const older = await user.call("threads.create", { workspace: { id }, title: "older" });
  const newer = await user.call("threads.create", { workspace: { id }, title: "newer" });
  return { older, newer };
}
const listed = async (user: Client, id: string) =>
  (await user.call("threads.list", { includeArchived: true })).threads.find((thread) => thread.id === id);

// spec: DMN-2091
// spec: PRT-745
test("tags are added and removed one by one, published, and kept across a restart without moving the thread", async () => {
  const first = await started();
  const user = client(first.test);
  const { older } = await twoThreads(user);
  user.subscribe(INDEX_TOPIC);
  const before = await listed(user, older.id);
  expect(before).not.toHaveProperty("tags");

  const tagged = await user.call("threads.tag", { threadId: older.id, add: ["#Work", " favourite ", "work"] });
  expect(tagged.tags).toEqual(["favourite", "work"]);
  await until(user, "the tags", (model) => model.index.threads.get(older.id)?.tags?.length === 2);
  // Another window's change leaves the others alone.
  const both = await client(first.test).call("threads.tag", {
    threadId: older.id,
    add: ["Été"],
    remove: ["WORK", "unknown"],
  });
  expect(both.tags).toEqual(["favourite", "été"]);
  expect(await listed(user, older.id)).toEqual({ ...before, ...both });
  expect([both.updatedAt, both.position]).toEqual([before?.updatedAt ?? -1, before?.position ?? -1]);

  await first.test.stop();
  const second = await started({}, first.test);
  const again = client(second.test);
  again.subscribe(INDEX_TOPIC);
  await until(again, "the kept tags", (model) => model.index.threads.get(older.id)?.tags?.join() === "favourite,été");

  const none = await again.call("threads.tag", { threadId: older.id, remove: ["favourite", "été"] });
  expect(none).not.toHaveProperty("tags");
  await until(again, "no tags", (model) => model.index.threads.get(older.id)?.tags === undefined);
});

// spec: DMN-2091
test("a word that is no tag, too many tags and an unknown thread change nothing; deleting a thread drops its tags", async () => {
  const { test: daemon, kernel } = await started();
  const user = client(daemon);
  const { older, newer } = await twoThreads(user);
  await user.call("threads.tag", { threadId: older.id, add: ["keep"] });
  for (const bad of ["", "#", "two words", "a,b", 'a"b', "a#b", "x".repeat(49), "a\u0000b"])
    expect(await failure(user.call("threads.tag", { threadId: older.id, add: ["fine", bad] }))).toBe("bad_request");
  expect(await failure(user.call("threads.tag", { threadId: older.id, add: "keep" as unknown as string[] }))).toBe(
    "bad_request",
  );
  const many = Array.from({ length: 32 }, (_, n) => `t${n}`);
  expect(await failure(user.call("threads.tag", { threadId: older.id, add: many }))).toBe("limit_reached");
  expect((await listed(user, older.id))?.tags).toEqual(["keep"]);
  expect((await user.call("threads.tag", { threadId: newer.id, add: many })).tags).toHaveLength(32);
  expect(await failure(user.call("threads.tag", { threadId: "missing", add: ["a"] }))).toBe("not_found");

  await user.call("threads.delete", { threadId: newer.id });
  const left = kernel.store.db.query<{ tag: string }, []>("SELECT tag FROM thread_tags").all();
  expect(left).toEqual([{ tag: "keep" }]);
});
