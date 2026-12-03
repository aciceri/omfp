// The flavor's activity log (`activity.ts`): agents' calls heard through `agent/call`, kept in the plugin's data
// folder, paged by the workspace method `activity.list`; `keep` bounds it and `activity: false` leaves it out.

import { afterEach, expect, test } from "bun:test";
import type { ServerFrame } from "@omfp/protocol";
import { resultOf } from "../../../daemon/test/kernel/support.ts";
import type { ActivityPage } from "../../src/widgets/activity/types.ts";
import { FlavorDaemon } from "./daemon.ts";

const running: FlavorDaemon[] = [];

afterEach(async () => {
  for (const daemon of running.splice(0)) await daemon.stop();
});

async function started(init: string): Promise<FlavorDaemon> {
  const daemon = await FlavorDaemon.start(init);
  running.push(daemon);
  return daemon;
}

const activityInit = (options: string) => `import { activityPlugin } from "@omfp/flavor";
export default (ctx) => { ctx.plugin(activityPlugin, ${options}); };`;

/** A new thread of the workspace, followed by the socket. */
async function newThread(daemon: FlavorDaemon, title: string): Promise<string> {
  const { id } = resultOf(
    await daemon.socket.request("threads.create", { workspace: { id: daemon.workspaceId }, title }),
  ) as { id: string };
  resultOf(await daemon.socket.request("subscribe", { topic: `thread/${id}` }));
  return id;
}

/** Has the fake agent of `threadId` call `method` with `params` and waits until it answered. */
async function agentCalls(daemon: FlavorDaemon, threadId: string, method: string, params: unknown): Promise<void> {
  const { socket } = daemon;
  const settled = socket.frames.length;
  const text = `call ${method} ${JSON.stringify(params)}`;
  resultOf(await socket.request("thread.prompt", { threadId, text }));
  await socket.next(`the answer to ${text}`, (frame: ServerFrame) => {
    if (frame.type !== "event" || socket.frames.indexOf(frame) < settled) return false;
    const event = frame.event as { kind: string; event?: { type: string } };
    return event.kind === "pi" && event.event?.type === "agent_settled";
  });
}

const list = async (daemon: FlavorDaemon, params: unknown) =>
  (await daemon.call("activity.list", params)) as ActivityPage;

// spec: DMN-160, DMN-161, PRT-086
test("the log keeps the workspace's agents' calls beyond reading, with cut params and errors", async () => {
  const daemon = await started(activityInit("{}"));
  const target = await newThread(daemon, "target");
  const agent = await newThread(daemon, "agent");
  await agentCalls(daemon, agent, "threads.update", { threadId: target, title: "t".repeat(300) });
  await agentCalls(daemon, agent, "threads.list", {});
  await agentCalls(daemon, agent, "threads.archive", { threadId: "missing" });

  const page = await list(daemon, {});
  expect(page.more).toBe(false);
  expect(page.entries.map((entry) => entry.method)).toEqual(["threads.archive", "threads.update"]);
  const [archive, update] = page.entries;
  expect(archive).toMatchObject({ threadId: agent, client: `thread/${agent}`, error: "no thread `missing`" });
  expect(update?.params).toEqual({ threadId: target, title: `${"t".repeat(200)}…` });
  expect(update?.error).toBeNull();
  expect((archive?.seq ?? 0) > (update?.seq ?? 0)).toBe(true);
  const older = await list(daemon, { before: archive?.seq ?? 0, limit: 1 });
  expect(older.entries.map((entry) => entry.method)).toEqual(["threads.update"]);
  expect((await list(daemon, { threadId: target })).entries).toEqual([]);
  // A window's own calls are not logged.
  resultOf(await daemon.socket.request("threads.update", { threadId: target, title: "by the user" }));
  expect((await list(daemon, { after: archive?.seq ?? 0 })).entries).toEqual([]);
  expect(await daemon.request("activity.list", { limit: -1 })).toMatchObject({
    ok: false,
    error: { code: "bad_request" },
  });

  // The log is the plugin's data: a reload of the init files and a restart keep it.
  resultOf(await daemon.socket.request("workspaces.reload_init", { workspaceId: daemon.workspaceId }));
  expect((await list(daemon, {})).entries).toEqual(page.entries);
  await daemon.restart();
  expect((await list(daemon, {})).entries).toEqual(page.entries);
});

// spec: DMN-160
test("`keep` bounds the log to its newest entries", async () => {
  const daemon = await started(activityInit("{ keep: 2 }"));
  const agent = await newThread(daemon, "agent");
  for (const title of ["one", "two", "three"])
    await agentCalls(daemon, agent, "threads.update", { threadId: agent, title });
  const page = await list(daemon, {});
  expect(page.entries.map((entry) => entry.params)).toEqual([
    { threadId: agent, title: "three" },
    { threadId: agent, title: "two" },
  ]);
});

// spec: DMN-160
test("`activity: false` leaves the log out: the workspace declares no activity.list", async () => {
  const daemon = await started(`import flavor from "@omfp/flavor";
export default (ctx) => { ctx.plugin(flavor, { activity: false, web: false, github: false }); };`);
  expect(await daemon.request("activity.list", {})).toMatchObject({ ok: false, error: { code: "not_found" } });
  // The other parts still load: word completion answers.
  expect(await daemon.call("prompts.predict_word", { text: "zz", cursor: 2 })).toEqual({ suffix: null });
});
