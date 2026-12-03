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
import { checkSettings, mergeSettings } from "../../src/workspace/settings.ts";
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
// spec: DMN-1205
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

// spec: DMN-1206
// spec: DMN-1205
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

// spec: DMN-1205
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

// spec: DMN-1205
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

  rmSync(alphaInit);
  await user.call("workspaces.reload_init", { workspaceId: alpha });
  // The running host keeps the depth it started with; its next start reads the new one.
  await user.call("thread.prompt", { threadId: inAlpha.id, text: "max depth" });
  expect(await depthReplies(kernel, inAlpha.id, (replies) => replies.length === 2)).toEqual([
    "max depth: 3",
    "max depth: 3",
  ]);
  kernel.threads.stop(inAlpha.id, false);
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

// spec: DMN-1073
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
