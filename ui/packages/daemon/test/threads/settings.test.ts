// Settings declared in code: the user's init file (in a temporary config folder) loaded alone in the user host gives
// the daemon-wide settings and keymap, `settings.set` changes them in memory until a restart or `workspaces.reload_init`,
// no config file is read or written, the workspaces' `agents.maxDepth` reaches their thread hosts when they start, the
// archive retention, and the user theme through `theme.css`, `theme.set` and `/theme.css`.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INDEX_TOPIC, type Settings } from "@omfp/protocol";
import { CallError, type Client } from "../../../client/src/index.ts";
import { deleteArchivedAfterMs } from "../../src/features/settings.ts";
import type { KernelContext } from "../../src/kernel/context.ts";
import { checkSettings, hostSettings, mergeSettings } from "../../src/workspace/settings.ts";
import { until, within } from "../kernel/support.ts";
import { cleanup, client, started, workspaceIds } from "./support.ts";

const WORKSPACE_HOST = new URL("../../src/hosts/workspace.ts", import.meta.url);

const folders: string[] = [];

afterEach(async () => {
  await cleanup();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A config folder with the user's init file `init` (none without it); its path and the init file's. */
function configDir(init?: string): { dir: string; userInit: string } {
  const dir = mkdtempSync(join(tmpdir(), "omfp-config-"));
  folders.push(dir);
  mkdirSync(dir, { recursive: true });
  const userInit = join(dir, "init.ts");
  if (init !== undefined) writeFileSync(userInit, init);
  return { dir, userInit };
}

const INIT = `
export default (ctx) => {
  ctx.settings({ ui: { density: "compact", fontSize: 15 }, daemon: { deleteArchivedAfter: "2d" } });
  ctx.keys.bind("Space t", "window.theme");
  ctx.keys.bind("g g", "");
  ctx.keys.bindIn("threads", "Ctrl-j", "thread.next", "1");
  ctx.settings({ ui: { fontSize: 16 }, agents: { maxDepth: 3 } });
};
`;

const DECLARED: Settings = {
  ui: { density: "compact", fontSize: 16 },
  daemon: { deleteArchivedAfter: "2d" },
  agents: { maxDepth: 3 },
  keymap: [
    { mode: "normal", keys: "Space t", command: "window.theme" },
    { mode: "normal", keys: "g g", command: "" },
    { mode: "threads", keys: "Ctrl-j", command: "thread.next", args: ["1"] },
  ],
  error: null,
};

/** The `code` of a failed call. */
async function failure(call: Promise<unknown>): Promise<string | undefined> {
  const error = await call.catch((error: unknown) => error);
  return error instanceof CallError && error.failure.kind === "daemon" ? error.failure.error.code : undefined;
}

// spec: DMN-1203
// spec: DMN-1272
// spec: PRT-231
// spec: PRT-453
test("the user's init file, loaded alone, declares the daemon-wide settings and keymap; no config file is read", async () => {
  const { dir, userInit } = configDir(INIT);
  writeFileSync(join(dir, "config.toml"), '[ui]\nskin = "boring"\n');
  const { test: daemon, kernel } = await started({ configDir: dir, userInit, workspaces: [] });
  const user = client(daemon);
  expect(await user.call("settings.get", {})).toEqual(DECLARED);
  expect(await deleteArchivedAfterMs(kernel)).toBe(2 * 86_400_000);
  user.subscribe(INDEX_TOPIC);
  await until(user, "the settings on the index", (model) => model.index.settings.ui.fontSize === 16);
  expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe('[ui]\nskin = "boring"\n');
});

// spec: DMN-1860
// spec: PRT-680
test("the modi of the user's init file reach every window with the settings, and follow a reload", async () => {
  const modus = (title: string) =>
    `export default (ctx) => { ctx.modi.define("finops", { title: "${title}", views: { home: { title: "Home", layout: "omfp:chat" } } }); };`;
  const { dir, userInit } = configDir(modus("FinOps"));
  const { test: daemon } = await started({ configDir: dir, userInit, workspaces: [] });
  const user = client(daemon);
  user.subscribe(INDEX_TOPIC);
  await until(user, "the modus", (model) => model.index.settings.modi?.[0]?.title === "FinOps");
  expect((await user.call("settings.get", {})).modi).toEqual([
    { id: "finops", title: "FinOps", views: [{ id: "home", title: "Home", layout: "omfp:chat" }], keymap: [] },
  ]);
  writeFileSync(userInit, modus("Costs"));
  await user.call("workspaces.reload_init", {});
  await until(user, "the edited modus", (model) => model.index.settings.modi?.[0]?.title === "Costs");
});

// spec: DMN-1206
// spec: DMN-1272
test("settings.set applies at once and writes nothing; reload_init and a restart bring the declared values back", async () => {
  const { dir, userInit } = configDir(INIT);
  const first = await started({ configDir: dir, userInit, workspaceHost: WORKSPACE_HOST });
  const user = client(first.test);
  user.subscribe(INDEX_TOPIC);
  const updated = await user.call("settings.set", {
    ui: { density: "normal", theme: "nord", fonts: { prose: "Literata, serif" } },
    keymap: [{ mode: "insert", keys: "Ctrl-s", command: "composer.send" }],
    daemon: { deleteArchivedAfter: "0" },
  });
  expect(updated.ui).toEqual({ density: "normal", fontSize: 16, theme: "nord", fonts: { prose: "Literata, serif" } });
  expect(updated.daemon).toEqual({ deleteArchivedAfter: "never" });
  expect(updated.keymap.at(-1)).toEqual({ mode: "insert", keys: "Ctrl-s", command: "composer.send" });
  expect(await deleteArchivedAfterMs(first.kernel)).toBeUndefined();
  await until(user, "the set settings on the index", (model) => model.index.settings.ui.theme === "nord");
  expect(await failure(user.call("settings.set", { ui: { density: "huge" as "compact" } }))).toBe("bad_request");
  expect(readdirSync(dir)).toEqual(["init.ts"]);

  await user.call("workspaces.reload_init", {});
  expect(await user.call("settings.get", {})).toEqual(DECLARED);
  await until(user, "the declared settings on the index", (model) => model.index.settings.ui.theme === undefined);

  await user.call("settings.set", { ui: { theme: "nord" } });
  user.close();
  await first.test.stop();
  const second = await started({ configDir: dir, userInit, workspaceHost: WORKSPACE_HOST }, first.test);
  expect(await client(second.test).call("settings.get", {})).toEqual(DECLARED);
  expect(readdirSync(dir)).toEqual(["init.ts"]);
});

// spec: DMN-1272
test("an edited user init file changes nothing until reload_init loads it again; its error is Settings.error", async () => {
  const { dir, userInit } = configDir(`export default (ctx) => { ctx.settings({ ui: { skin: "boring" } }); };`);
  const { test: daemon } = await started({ configDir: dir, userInit, workspaceHost: WORKSPACE_HOST });
  const user = client(daemon);
  const [workspaceId] = await workspaceIds(user);
  expect((await user.call("settings.get", {})).ui).toEqual({ skin: "boring" });

  writeFileSync(userInit, `export default (ctx) => { ctx.settings({ ui: { skin: "crush", theme: "nord" } }); };`);
  expect((await user.call("settings.get", {})).ui).toEqual({ skin: "boring" });
  // Reloading one workspace loads the user's init file again in the user host too.
  await user.call("workspaces.reload_init", { workspaceId: workspaceId ?? "" });
  expect((await user.call("settings.get", {})).ui).toEqual({ skin: "crush", theme: "nord" });

  writeFileSync(userInit, `export default (ctx) => { ctx.settings({ ui: { what: 1 } }); };`);
  await user.call("workspaces.reload_init", {});
  const broken = await user.call("settings.get", {});
  expect(broken.ui).toEqual({});
  expect(broken.error).toContain(`${userInit}: `);
  expect(broken.error).toContain("unknown key `ui.what`");
});

// spec: DMN-1272
test("a user init plugin that needs a workspace waits in the user host, without error", async () => {
  const { dir, userInit } = configDir(`
export default (ctx) => {
  ctx.settings({ ui: { skin: "boring" } });
  ctx.use({ inject: ["omfp"], apply: (inner) => inner.settings({ agents: { maxDepth: 1 } }) });
};
`);
  const { test: daemon } = await started({ configDir: dir, userInit, workspaces: [] });
  expect(await client(daemon).call("settings.get", {})).toEqual({ ui: { skin: "boring" }, keymap: [], error: null });
});

/** The `max depth: <n>` replies of the fake thread `threadId` once `done` holds for them. */
function depthReplies(
  kernel: KernelContext,
  threadId: string,
  done: (replies: string[]) => boolean,
): Promise<string[]> {
  const thread = kernel.threads.require(threadId);
  const replies = () => JSON.stringify(thread.state.transcript).match(/max depth: \d+/g) ?? [];
  const { promise, resolve } = Promise.withResolvers<string[]>();
  const check = () => {
    if (!done(replies())) return;
    stop();
    resolve(replies());
  };
  const stop = kernel.threads.onThreadEvent(threadId, check);
  check();
  return within("the max depth replies", promise);
}

async function depthOf(kernel: KernelContext, user: Client, workspaceId: string) {
  const { id } = await user.call("threads.create", { workspace: { id: workspaceId }, prompt: "max depth" });
  return { id, replies: await depthReplies(kernel, id, (replies) => replies.length > 0) };
}

/** Resolves once the thread `threadId` stopped and runs again, as a restart of its host. */
function restartOf(kernel: KernelContext, threadId: string): Promise<void> {
  const restarted = Promise.withResolvers<void>();
  let stopped = false;
  const stop = kernel.threads.onThreadEvent(threadId, (event) => {
    if (event.kind !== "process") return;
    if (event.state.state === "stopped") stopped = true;
    else if (stopped && event.state.state === "running") restarted.resolve();
  });
  return within("the thread's restart", restarted.promise).finally(stop);
}

// spec: DMN-1204
// spec: AGT-411
test("agents.maxDepth: a workspace's init file overrides the user's; a thread host reads it when it starts", async () => {
  const { dir, userInit } = configDir(`export default (ctx) => { ctx.settings({ agents: { maxDepth: 1 } }); };`);
  const { test: daemon, kernel } = await started({ configDir: dir, userInit, workspaceHost: WORKSPACE_HOST });
  const user = client(daemon);
  const [alpha, beta] = await workspaceIds(user);
  if (alpha === undefined || beta === undefined) throw new Error("no workspaces");
  const alphaInit = join(daemon.workspaces[0] ?? "", ".omfp", "init.ts");
  mkdirSync(join(daemon.workspaces[0] ?? "", ".omfp"));
  writeFileSync(alphaInit, `export default (ctx) => { ctx.settings({ agents: { maxDepth: 3 } }); };`);
  await user.call("workspaces.reload_init", {});

  const inAlpha = await depthOf(kernel, user, alpha);
  expect(inAlpha.replies).toEqual(["max depth: 3"]);
  expect((await depthOf(kernel, user, beta)).replies).toEqual(["max depth: 1"]);
  // The user's own value counts daemon-wide too.
  expect((await user.call("settings.get", {})).agents).toEqual({ maxDepth: 1 });

  const restarted = restartOf(kernel, inAlpha.id);
  rmSync(alphaInit);
  await user.call("workspaces.reload_init", { workspaceId: alpha });
  // Nobody stops the idle thread: the daemon restarts its host, which reads the new depth.
  await restarted;
  await user.call("thread.prompt", { threadId: inAlpha.id, text: "max depth" });
  const after = await depthReplies(kernel, inAlpha.id, (replies) => replies.at(-1) === "max depth: 1");
  expect(after.at(-1)).toBe("max depth: 1");
});

// spec: DMN-1061
test("the startup cleanup of archived threads follows the declared retention, not the default", async () => {
  const { dir, userInit } = configDir(
    `export default (ctx) => { ctx.settings({ daemon: { deleteArchivedAfter: "never" } }); };`,
  );
  const first = await started({ configDir: dir, userInit });
  const user = client(first.test);
  const [workspaceId] = await workspaceIds(user);
  if (workspaceId === undefined) throw new Error("no workspace");
  const old = await user.call("threads.create", { workspace: { id: workspaceId }, title: "old" });
  await user.call("threads.archive", { threadId: old.id });
  // Archived long before the default seven days.
  first.kernel.threads.update(old.id, { archivedAt: 1 });
  user.close();
  await first.test.stop();

  const second = await started({ configDir: dir, userInit }, first.test);
  await client(second.test).call("settings.get", {});
  expect(second.kernel.threads.get(old.id)).toBeDefined();
});

// spec: DMN-1203
test("declared values are checked, and later declarations merge over earlier ones", () => {
  expect(() => checkSettings({ ui: { fontSize: 40 } })).toThrow("ui.fontSize");
  expect(() => checkSettings({ ui: { recentThreads: "some" } })).toThrow("ui.recentThreads");
  expect(() => checkSettings({ ui: { fonts: { serif: "x" } } })).toThrow("ui.fonts.serif");
  expect(() => checkSettings({ daemon: { deleteArchivedAfter: "7 days" } })).toThrow("no time");
  expect(() => checkSettings({ agents: { maxDepth: 0 } })).toThrow("agents.maxDepth");
  expect(() => checkSettings({ theme: "nord" })).toThrow("unknown key `theme`");
  expect(checkSettings({ daemon: { deleteArchivedAfter: "0" } })).toEqual({ daemon: { deleteArchivedAfter: "never" } });
  const user = checkSettings({ ui: { skin: "boring", fonts: { prose: "Literata", code: "Mono" } } });
  const workspace = checkSettings({ ui: { skin: null, fonts: { code: "Iosevka" } }, agents: { maxDepth: 3 } });
  expect(mergeSettings(user, workspace)).toEqual({
    ui: { fonts: { prose: "Literata", code: "Iosevka" } },
    agents: { maxDepth: 3 },
  });
});

// spec: DMN-1207
test("agents.codemode takes true, false or null; a false one survives a merge, null restores the default", () => {
  expect(() => checkSettings({ agents: { codemode: "no" } })).toThrow("`agents.codemode` must be true or false");
  const user = checkSettings({ agents: { codemode: false, maxDepth: 3 } });
  expect(user).toEqual({ agents: { codemode: false, maxDepth: 3 } });
  expect(mergeSettings(user, checkSettings({ agents: { maxDepth: 1 } }))).toEqual({
    agents: { codemode: false, maxDepth: 1 },
  });
  expect(mergeSettings(user, checkSettings({ agents: { codemode: null } }))).toEqual({ agents: { maxDepth: 3 } });
});

// spec: DMN-1208
test("agents.compaction and agents.retry take a switch or pi's knobs, merged key by key", () => {
  expect(() => checkSettings({ agents: { retry: "no" } })).toThrow("`agents.retry` must be true, false or an object");
  expect(() => checkSettings({ agents: { compaction: { enabled: 1 } } })).toThrow("`agents.compaction.enabled`");
  expect(() => checkSettings({ agents: { retry: { maxRetries: -1 } } })).toThrow("`agents.retry.maxRetries`");
  expect(() => checkSettings({ agents: { retry: { delay: 5 } } })).toThrow("unknown key `agents.retry.delay`");
  expect(hostSettings(undefined)).toEqual({
    maxDepth: 2,
    codemode: true,
    compaction: { enabled: true },
    retry: { enabled: true },
    queue: { steering: "all", followUp: "one-at-a-time" },
  });
  const user = checkSettings({ agents: { retry: false, compaction: { reserveTokens: 8000, keepRecentTokens: 9000 } } });
  expect(user).toEqual({
    agents: { retry: { enabled: false }, compaction: { reserveTokens: 8000, keepRecentTokens: 9000 } },
  });
  const workspace = checkSettings({ agents: { retry: { maxRetries: 5 }, compaction: { keepRecentTokens: null } } });
  const merged = mergeSettings(user, workspace);
  expect(hostSettings(merged.agents)).toMatchObject({
    compaction: { enabled: true, reserveTokens: 8000 },
    retry: { enabled: false, maxRetries: 5 },
  });
  expect(mergeSettings(merged, checkSettings({ agents: { retry: null } })).agents?.retry).toBeUndefined();
});

// spec: DMN-1361
test("agents.queue takes how pi delivers queued steers and follow-ups, merged key by key", () => {
  expect(() => checkSettings({ agents: { queue: "all" } })).toThrow("`agents.queue` must be an object");
  expect(() => checkSettings({ agents: { queue: { steering: "both" } } })).toThrow(
    "`agents.queue.steering` must be `all` or `one-at-a-time`",
  );
  expect(() => checkSettings({ agents: { queue: { steer: "all" } } })).toThrow(
    "unknown key `agents.queue.steer`: it takes steering, followUp",
  );
  // Steers go in together, follow-ups one at a time, unless declared otherwise.
  expect(hostSettings(undefined).queue).toEqual({ steering: "all", followUp: "one-at-a-time" });
  const user = checkSettings({ agents: { queue: { steering: "one-at-a-time", followUp: "all" } } });
  expect(user).toEqual({ agents: { queue: { steering: "one-at-a-time", followUp: "all" } } });
  const merged = mergeSettings(user, checkSettings({ agents: { queue: { followUp: null } } }));
  expect(merged).toEqual({ agents: { queue: { steering: "one-at-a-time" } } });
  expect(hostSettings(merged.agents).queue).toEqual({ steering: "one-at-a-time", followUp: "one-at-a-time" });
  expect(mergeSettings(merged, checkSettings({ agents: { queue: null } })).agents?.queue).toBeUndefined();
});

// spec: DMN-1362
test("agents.model takes provider/id and agents.thinkingLevel one of pi's levels; null restores the default", () => {
  expect(() => checkSettings({ agents: { model: "claude" } })).toThrow('`agents.model` must be "<provider>/<id>"');
  expect(() => checkSettings({ agents: { model: "anthropic/" } })).toThrow("`agents.model`");
  expect(() => checkSettings({ agents: { model: 5 } })).toThrow("`agents.model`");
  expect(() => checkSettings({ agents: { thinkingLevel: "loud" } })).toThrow("`agents.thinkingLevel` must be one of");
  const user = checkSettings({ agents: { model: "anthropic/claude-opus-5-5", thinkingLevel: "low" } });
  expect(user).toEqual({ agents: { model: "anthropic/claude-opus-5-5", thinkingLevel: "low" } });
  expect(mergeSettings(user, checkSettings({ agents: { model: "openai/gpt-x", thinkingLevel: null } }))).toEqual({
    agents: { model: "openai/gpt-x" },
  });
  // Not read when a thread's host starts: a change restarts nothing.
  expect(hostSettings(user.agents)).toEqual(hostSettings(undefined));
});

/** The model and thinking level stored for thread `threadId`, `undefined` for none. */
function storedChoice(kernel: KernelContext, threadId: string): unknown {
  return (
    kernel.store.db
      .query(
        "SELECT provider, model_id AS modelId, thinking_level AS thinkingLevel FROM thread_models WHERE thread_id = ?",
      )
      .get(threadId) ?? undefined
  );
}

// spec: DMN-1362, DMN-1204
test("new threads store their workspace's agents.model and thinkingLevel; existing threads keep theirs", async () => {
  const { dir, userInit } = configDir(
    `export default (ctx) => { ctx.settings({ agents: { model: "anthropic/user-model", thinkingLevel: "low" } }); };`,
  );
  const { test: daemon, kernel } = await started({ configDir: dir, userInit, workspaceHost: WORKSPACE_HOST });
  const user = client(daemon);
  const [alpha, beta] = await workspaceIds(user);
  if (alpha === undefined || beta === undefined) throw new Error("no workspaces");
  const alphaInit = join(daemon.workspaces[0] ?? "", ".omfp", "init.ts");
  mkdirSync(join(daemon.workspaces[0] ?? "", ".omfp"));
  writeFileSync(alphaInit, `export default (ctx) => { ctx.settings({ agents: { model: "openai/alpha-model" } }); };`);
  await user.call("workspaces.reload_init", {});

  const inBeta = await user.call("threads.create", { workspace: { id: beta } });
  expect(storedChoice(kernel, inBeta.id)).toEqual({
    provider: "anthropic",
    modelId: "user-model",
    thinkingLevel: "low",
  });
  const inAlpha = await user.call("threads.create", { workspace: { id: alpha }, thinkingLevel: "high" });
  // The call's own thinking level wins; the workspace's model is over the user's.
  expect(storedChoice(kernel, inAlpha.id)).toEqual({
    provider: "openai",
    modelId: "alpha-model",
    thinkingLevel: "high",
  });

  writeFileSync(alphaInit, `export default (ctx) => { ctx.settings({ agents: { model: "openai/other" } }); };`);
  await user.call("workspaces.reload_init", { workspaceId: alpha });
  expect(storedChoice(kernel, inAlpha.id)).toEqual({
    provider: "openai",
    modelId: "alpha-model",
    thinkingLevel: "high",
  });
  const later = await user.call("threads.create", { workspace: { id: alpha } });
  expect(storedChoice(kernel, later.id)).toEqual({ provider: "openai", modelId: "other", thinkingLevel: "low" });

  // Without the settings, nothing is stored: the thread follows the daemon's model.
  rmSync(alphaInit);
  writeFileSync(userInit, "export default () => {};");
  await user.call("workspaces.reload_init", {});
  const plain = await user.call("threads.create", { workspace: { id: alpha } });
  expect(storedChoice(kernel, plain.id)).toBeUndefined();
});

// spec: DMN-1362
test("a thread made with its new workspace stores the user's agents.model", async () => {
  const { dir, userInit } = configDir(
    `export default (ctx) => { ctx.settings({ agents: { model: "anthropic/user-model" } }); };`,
  );
  const root = mkdtempSync(join(tmpdir(), "omfp-model-root-"));
  folders.push(root);
  const { test: daemon, kernel } = await started({
    configDir: dir,
    userInit,
    home: root,
    workspaceHost: WORKSPACE_HOST,
  });
  const user = client(daemon);
  const thread = await user.call("threads.create", { workspace: { new: { name: "fresh" } } });
  expect(storedChoice(kernel, thread.id)).toEqual({
    provider: "anthropic",
    modelId: "user-model",
    thinkingLevel: null,
  });
});

// spec: DMN-1362
test("an init file awaiting threads.create in its own workspace while it loads does not wait for itself", async () => {
  const { dir, userInit } = configDir(
    `export default (ctx) => { ctx.settings({ agents: { model: "anthropic/user-model" } }); };`,
  );
  const first = await started({ configDir: dir, userInit, workspaceHost: WORKSPACE_HOST });
  mkdirSync(join(first.test.workspaces[0] ?? "", ".omfp"));
  writeFileSync(
    join(first.test.workspaces[0] ?? "", ".omfp", "init.ts"),
    [
      "export default async (ctx) => {",
      '  ctx.settings({ agents: { model: "openai/alpha-model" } });',
      '  await ctx.call("threads.create", { workspace: { id: ctx.omfp.workspaceId }, title: "from init" });',
      "};",
    ].join("\n"),
  );
  await first.test.stop();
  // The daemon starts the workspace's host, whose init file waits for the thread: a call waiting for that start would
  // only end with the host killed at its deadline.
  const { test: daemon } = await started({ configDir: dir, userInit, workspaceHost: WORKSPACE_HOST }, first.test);
  const user = client(daemon);
  const [alpha] = await workspaceIds(user);
  user.subscribe(INDEX_TOPIC);
  const made = until(user, "the thread of the init file", (model) =>
    [...model.index.threads.values()].some((thread) => thread.workspaceId === alpha && thread.title === "from init"),
  );
  await within("the thread of the init file", made, () => "", 1_500);
});

// spec: DMN-1209
test("agents.jobs and agents.subagents take whole-number knobs, no switch, merged key by key", () => {
  expect(() => checkSettings({ agents: { jobs: true } })).toThrow("`agents.jobs` must be an object");
  expect(() => checkSettings({ agents: { subagents: { enabled: false } } })).toThrow(
    "unknown key `agents.subagents.enabled`: it takes budgetNoticePercent, budgetStopPercent",
  );
  expect(() => checkSettings({ agents: { jobs: { notifyMaxLines: 1.5 } } })).toThrow("`agents.jobs.notifyMaxLines`");
  const user = checkSettings({ agents: { jobs: { readyTimeoutSeconds: 60, notifyMaxLines: 3 } } });
  const workspace = checkSettings({
    agents: { jobs: { notifyMaxLines: null, notifyWindowSeconds: 2 }, subagents: { budgetStopPercent: 200 } },
  });
  expect(mergeSettings(user, workspace).agents).toEqual({
    jobs: { readyTimeoutSeconds: 60, notifyWindowSeconds: 2 },
    subagents: { budgetStopPercent: 200 },
  });
});

// spec: DMN-1203
// spec: DMN-1228
test("threads, daemon and ui values are checked key by key; null restores a default", () => {
  expect(() => checkSettings({ threads: { autoResume: "yes" } })).toThrow("`threads.autoResume` must be true or false");
  expect(() => checkSettings({ threads: { autoResumeCrashLimit: -1 } })).toThrow(
    "`threads.autoResumeCrashLimit` must be a whole number from 0",
  );
  expect(() => checkSettings({ threads: { autoResumeCrashWindowMinutes: 0 } })).toThrow(
    "`threads.autoResumeCrashWindowMinutes` must be a whole number from 1",
  );
  expect(() => checkSettings({ threads: { resume: true } })).toThrow(
    "unknown key `threads.resume`: it takes autoResume, autoResumeCrashLimit, autoResumeCrashWindowMinutes, prewarm",
  );
  expect(() => checkSettings({ threads: [] })).toThrow("`threads` must be an object");
  expect(
    checkSettings({
      threads: { autoResume: true, autoResumeCrashLimit: 0, autoResumeCrashWindowMinutes: null, other: undefined },
    }),
  ).toEqual({ threads: { autoResume: true, autoResumeCrashLimit: 0, autoResumeCrashWindowMinutes: null } });
  expect(() => checkSettings({ daemon: { deleteArchivedAfter: 7 } })).toThrow(
    '`daemon.deleteArchivedAfter` must be a string like "7d", or "never"',
  );
  expect(() => checkSettings({ daemon: { keep: "7d" } })).toThrow("unknown key `daemon.keep`");
  expect(checkSettings({ daemon: { deleteArchivedAfter: "007d" } })).toEqual({ daemon: { deleteArchivedAfter: "7d" } });
  expect(checkSettings({ daemon: { deleteArchivedAfter: null } })).toEqual({ daemon: { deleteArchivedAfter: null } });
  expect(() => checkSettings({ daemon: { terminalHangUpGraceMs: -1 } })).toThrow(
    "`daemon.terminalHangUpGraceMs` must be a whole number from 0",
  );
  expect(checkSettings({ daemon: { terminalHangUpGraceMs: 0 } })).toEqual({ daemon: { terminalHangUpGraceMs: 0 } });
  expect(() => checkSettings({ ui: { showXdevNotices: "no" } })).toThrow("`ui.showXdevNotices` must be true or false");
  expect(() => checkSettings({ agents: { depth: 2 } })).toThrow("unknown key `agents.depth`");
});

// spec: DMN-1447
test("threads.prewarm takes only 0, 1 or null, which deletes an earlier declaration", () => {
  const on = checkSettings({ threads: { prewarm: 1 } });
  expect(on.threads?.prewarm).toBe(1);
  expect(checkSettings({ threads: { prewarm: 0 } }).threads?.prewarm).toBe(0);
  expect(mergeSettings(on, checkSettings({ threads: { prewarm: null } })).threads?.prewarm).toBeUndefined();
  for (const prewarm of [-1, 0.5, 2, "1", true]) {
    expect(() => checkSettings({ threads: { prewarm } })).toThrow("`threads.prewarm` must be 0 or 1");
  }
});

/** The `host settings` replies of the fake thread `threadId`, parsed, once `done` holds for them. */
async function hostReplies(
  kernel: KernelContext,
  threadId: string,
  done: (replies: unknown[]) => boolean,
): Promise<unknown[]> {
  const thread = kernel.threads.require(threadId);
  const prefix = "host settings: ";
  const replies = () =>
    thread.state.transcript.flatMap(({ message }) =>
      message.role !== "assistant"
        ? []
        : (message.content ?? []).flatMap((block) =>
            block.type === "text" && block.text?.startsWith(prefix)
              ? [JSON.parse(block.text.slice(prefix.length))]
              : [],
          ),
    );
  const { promise, resolve } = Promise.withResolvers<void>();
  const check = () => {
    if (done(replies())) resolve();
  };
  const stop = kernel.threads.onThreadEvent(threadId, check);
  check();
  await within("the host settings replies", promise).finally(stop);
  return replies();
}

// spec: DMN-1208, DMN-1361, AGT-411, AGT-412, AGT-434, AGT-435
test("a change of the agents settings a host starts with restarts the idle thread with the new values", async () => {
  const { dir, userInit } = configDir(`export default (ctx) => { ctx.settings({ agents: { retry: false } }); };`);
  const { test: daemon, kernel } = await started({ configDir: dir, userInit, workspaceHost: WORKSPACE_HOST });
  const user = client(daemon);
  const [alpha] = await workspaceIds(user);
  if (alpha === undefined) throw new Error("no workspace");
  // The workspace's host has loaded the init files: the thread starts with their settings.
  await user.call("workspaces.reload_init", { workspaceId: alpha });
  const { id } = await user.call("threads.create", { workspace: { id: alpha }, prompt: "host settings" });
  const defaults = {
    maxDepth: 2,
    codemode: true,
    compaction: { enabled: true },
    retry: { enabled: false },
    queue: { steering: "all", followUp: "one-at-a-time" },
  };
  expect((await hostReplies(kernel, id, (replies) => replies.length > 0)).at(-1)).toEqual(defaults);

  // Nobody stops the thread: the daemon restarts it once it sees each change of the workspace's init file.
  const init = join(daemon.workspaces[0] ?? "", ".omfp", "init.ts");
  mkdirSync(join(daemon.workspaces[0] ?? "", ".omfp"));
  const changes: [string, object][] = [
    [
      "{ retry: { maxRetries: 5 }, compaction: false }",
      { ...defaults, compaction: { enabled: false }, retry: { enabled: false, maxRetries: 5 } },
    ],
    ["{ codemode: false }", { ...defaults, codemode: false }],
    ["{ maxDepth: 4 }", { ...defaults, maxDepth: 4 }],
    [
      '{ queue: { steering: "one-at-a-time" } }',
      { ...defaults, queue: { steering: "one-at-a-time", followUp: "one-at-a-time" } },
    ],
  ];
  for (const [agents, expected] of changes) {
    const restarted = restartOf(kernel, id);
    writeFileSync(init, `export default (ctx) => { ctx.settings({ agents: ${agents} }); };`);
    await user.call("workspaces.reload_init", { workspaceId: alpha });
    await restarted;
    await user.call("thread.prompt", { threadId: id, text: "host settings" });
    const replies = await hostReplies(kernel, id, (replies) => Bun.deepEquals(replies.at(-1), expected));
    expect(replies.at(-1)).toEqual(expected);
  }
  // The host starts five times. Each restart and reply still has its own five-second deadline.
}, 20_000);

// spec: UI-1100
test("ui.desktop takes a downloads folder, permission lists and the popup wait, merged key by key", () => {
  expect(() => checkSettings({ ui: { desktop: { downloads: "Downloads" } } })).toThrow("ui.desktop.downloads");
  expect(() => checkSettings({ ui: { desktop: { popupWait: 0 } } })).toThrow("ui.desktop.popupWait");
  expect(() => checkSettings({ ui: { desktop: { pagePermissions: "notifications" } } })).toThrow(
    "ui.desktop.pagePermissions",
  );
  expect(() => checkSettings({ ui: { desktop: { webPermissions: ["media"] } } })).toThrow("`microphone` or `camera`");
  expect(() => checkSettings({ ui: { desktop: { proxy: null } } })).toThrow("unknown key `ui.desktop.proxy`");
  const user = checkSettings({ ui: { desktop: { downloads: "~/Inbox", webPermissions: ["geolocation"] } } });
  const later = checkSettings({ ui: { desktop: { webPermissions: null, popupWait: 30 } } });
  expect(mergeSettings(user, later)).toEqual({ ui: { desktop: { downloads: "~/Inbox", popupWait: 30 } } });
});

// spec: DMN-1273
// spec: DMN-1077
test("the user theme is read from the config folder, set with theme.set and served at /theme.css", async () => {
  const { dir, userInit } = configDir(`export default (ctx) => { ctx.settings({ ui: { theme: "matugen" } }); };`);
  writeFileSync(join(dir, "theme.css"), ":root { --accent: red; }");
  const ignored = Promise.withResolvers<void>();
  const log = (line: string) => {
    if (line.includes("theme.css: the file is")) ignored.resolve();
  };
  const { test: daemon } = await started({ configDir: dir, userInit, log });
  const user = client(daemon);
  expect(await user.call("theme.get", {})).toEqual({ css: ":root { --accent: red; }" });
  const origin = daemon.daemon.url.replace(/^ws/, "http").replace(/\/api\/ws$/, "");
  const served = await fetch(`${origin}/theme.css`);
  expect(served.headers.get("content-type")).toContain("text/css");
  expect(await served.text()).toBe(":root { --accent: red; }");

  user.subscribe(INDEX_TOPIC);
  await user.call("theme.set", { css: "body { color: blue; }" });
  await until(user, "the new theme", (model) => model.index.theme.css === "body { color: blue; }");
  expect(readFileSync(join(dir, "theme.css"), "utf8")).toBe("body { color: blue; }");
  expect(await (await fetch(`${origin}/theme.css`)).text()).toBe("body { color: blue; }");
  expect(await failure(user.call("theme.set", { css: "x".repeat(1024 * 1024 + 1) }))).toBe("bad_request");
  // A theme file over 1 MiB is not read: the previous theme stays.
  writeFileSync(join(dir, "theme.css"), `/* ${"y".repeat(1024 * 1024)} */`);
  await within("the theme over 1 MiB ignored", ignored.promise);
  expect(await user.call("theme.get", {})).toEqual({ css: "body { color: blue; }" });
  // Only the `matugen` theme applies the user's CSS.
  await user.call("settings.set", { ui: { theme: "nord" } });
  expect(await (await fetch(`${origin}/theme.css`)).text()).toBe("");
  await user.call("theme.set", { css: null });
  expect(await user.call("theme.get", {})).toEqual({ css: null });
});

// spec: DMN-1206
test("without a user init file the settings are the defaults, changed in memory", async () => {
  const { test: daemon } = await started();
  const user = client(daemon);
  expect(await user.call("settings.get", {})).toEqual({ ui: {}, keymap: [], error: null });
  const set = await user.call("settings.set", { ui: { motion: "reduced" } });
  expect(set.ui).toEqual({ motion: "reduced" });
  expect(await user.call("theme.get", {})).toEqual({ css: null });
});
