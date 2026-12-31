// Workspaces through the protocol against a real daemon (fake hosts, port 0, a temporary directory with a workspaces
// root): creating one as a new folder (directly or for a new thread), renaming, reordering, rescanning and removing,
// and what of it a restart keeps.

import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INDEX_TOPIC, type IndexSnapshot } from "@omfp/protocol";
import { CallError, type Client } from "../../../client/src/index.ts";
import type { DaemonOptions } from "../../src/index.ts";
import type { Feature } from "../../src/kernel/context.ts";
import {
  removeDir,
  type TestDaemon,
  type TestDaemonPaths,
  testDaemon,
  testDaemonPaths,
  until,
  client as wsClient,
} from "./support.ts";

const running: TestDaemon[] = [];
const clients: Client[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const test of running.splice(0)) {
    await test.stop();
    removeDir(test);
  }
});

/** A daemon whose workspaces root is `<dir>/home`, beside the command line's `alpha` and `beta`. */
async function started(
  overrides: Partial<DaemonOptions> = {},
  paths: TestDaemonPaths = testDaemonPaths(),
): Promise<TestDaemon> {
  const test = await testDaemon({ home: join(paths.dir, "home"), ...overrides }, paths);
  running.push(test);
  return test;
}

/** Stops `test` and starts it again on the same data. */
async function restarted(test: TestDaemon): Promise<TestDaemon> {
  await test.stop();
  running.splice(running.indexOf(test), 1);
  return started({}, test);
}

function client(test: TestDaemon): Client {
  const created = wsClient(test.daemon);
  clients.push(created);
  return created;
}

/** The failure of a call that must fail. */
async function failure(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => undefined,
    (error: unknown) => (error instanceof CallError ? error.failure : error),
  );
}

// spec: DMN-1715, PRT-636
test("offline imports and local workspaces share a persistent order without becoming local folders", async () => {
  const paths = testDaemonPaths();
  const userInit = join(paths.dir, "init.ts");
  const tokenFile = join(paths.dir, "peer-token");
  writeFileSync(tokenFile, "test");
  writeFileSync(
    userInit,
    `export default ctx=>{ctx.workspaces.local(${JSON.stringify(join(paths.dir, "outside"))}); for(const name of ["docs","tasks"])ctx.workspaces.remote(name,{machine:"peer",origin:"http://127.0.0.1:1",tokenFile:${JSON.stringify(tokenFile)}});}`,
  );
  const options = { userInit, workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url) };
  const first = await started(options, paths);
  const user = client(first);
  const [one, two] = (await user.call("settings.get", {})).remoteIndexes ?? [];
  const [alpha, beta, outside] = (await user.call("workspaces.list", {})).workspaces;
  if (!one || !two || !alpha || !beta || !outside) throw new Error("Missing sections");
  await user.call("workspaces.reorder", { workspaceId: two, beforeId: beta.id });
  expect((await user.call("settings.get", {})).remotePositions).toEqual({ [two]: 1, [one]: 4 });
  await user.call("workspaces.reorder", { workspaceId: beta.id, beforeId: two });
  await user.call("workspaces.reorder", { workspaceId: alpha.id, beforeId: one });
  await user.call("workspaces.reorder", { workspaceId: outside.id, beforeId: beta.id });
  expect(await names(user)).toEqual(["outside", "beta", "alpha"]);
  expect((await user.call("settings.get", {})).remotePositions).toEqual({ [two]: 2, [one]: 4 });
  expect(
    await failure(user.call("workspaces.reorder", { workspaceId: one, beforeId: "remote.index.unknown" })),
  ).toMatchObject({ error: { code: "not_found" } });
  expect(await failure(user.call("workspaces.reorder", { workspaceId: one, beforeId: one }))).toMatchObject({
    error: { code: "bad_request" },
  });
  user.close();
  await first.stop();
  running.splice(running.indexOf(first), 1);
  const again = client(await started(options, paths));
  expect(await names(again)).toEqual(["outside", "beta", "alpha"]);
  again.subscribe(INDEX_TOPIC);
  await until(again, "the index", (model) => model.topic(INDEX_TOPIC)?.sync.kind === "live");
  expect(again.model.index.settings.remotePositions).toEqual({ [two]: 2, [one]: 4 });
  await again.call("workspaces.remove", { workspaceId: outside.id });
  expect(again.model.index.settings.remotePositions).toEqual({ [two]: 1, [one]: 3 });
  await again.call("workspaces.reload_init", {});
  expect(await names(again)).toEqual(["beta", "alpha", "outside"]);
  expect((await again.call("settings.get", {})).remotePositions).toEqual({ [two]: 1, [one]: 3 });
}, 15000);

async function names(user: Client): Promise<string[]> {
  return (await user.call("workspaces.list", {})).workspaces.map(({ name }) => name);
}

// spec: DMN-1714
test("local declarations share command-line identities and restore the workspace and its threads", async () => {
  const paths = testDaemonPaths();
  const userInit = join(paths.dir, "init.ts");
  const folder = join(paths.dir, "outside");
  const alias = join(paths.dir, "alpha", "linked");
  const declare = (...folders: string[]) =>
    writeFileSync(
      userInit,
      `export default ctx => { for (const dir of ${JSON.stringify(folders)}) ctx.workspaces.local(dir) }`,
    );
  declare(folder, alias, join(paths.dir, "alpha"));
  const options = { userInit, workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url) };
  const first = await started(options, paths);
  const user = client(first);
  expect(await names(user)).toEqual(["alpha", "beta", "outside"]);
  const [alpha, , local] = (await user.call("workspaces.list", {})).workspaces;
  const id = local?.id ?? "";
  const thread = await user.call("threads.create", { workspace: { id }, title: "Kept" });
  await user.call("workspaces.update", { workspaceId: id, name: "kept" });
  await user.call("workspaces.reorder", { workspaceId: id, beforeId: alpha?.id ?? "" });
  await first.stop();
  running.splice(running.indexOf(first), 1);

  declare(alias);
  // Open the same source as a window subscribing immediately, before the user worker can answer.
  const initial = Promise.withResolvers<IndexSnapshot>();
  const capture: Feature = {
    install(k) {
      initial.resolve(
        k.topics.open("index").then((source) => {
          const subscription = source.subscribe(undefined, () => {});
          subscription.close();
          if (subscription.result.mode !== "snapshot") throw new Error("expected an initial snapshot");
          return subscription.result.state as IndexSnapshot;
        }),
      );
    },
  };
  const again = client(await started({ ...options, features: [capture] }, paths));
  const snapshot = await initial.promise;
  expect(snapshot.workspaces.find((w) => w.id === id)?.threadIds).toEqual([thread.id]);
  expect(snapshot.threads.find((t) => t.id === thread.id)?.title).toBe("Kept");
  expect(await names(again)).toEqual(["kept", "alpha", "beta"]);
  expect((await again.call("workspaces.list", {})).workspaces[0]).toMatchObject({
    id,
    path: folder,
    threadIds: [thread.id],
  });
  again.subscribe(INDEX_TOPIC);
  await until(again, "the restored thread", (model) => model.index.threads.get(thread.id)?.title === "Kept");
  const extra = join(paths.dir, "extra");
  mkdirSync(extra);
  declare(extra);
  const reload = await again.call("workspaces.reload_init", {});
  expect(reload.workspaces.flatMap((w) => w.errors)).toEqual([]);
  await again.call("workspaces.reload_init", {});
  expect(await names(again)).toEqual(["kept", "alpha", "beta", "extra"]);
  await until(again, "the added workspace", (model) =>
    [...model.index.workspaces.values()].some((w) => w.path === extra),
  );
});

// spec: DMN-1714, DMN-933
test("new home folders cannot take a declared workspace's stored name", async () => {
  const paths = testDaemonPaths();
  const userInit = join(paths.dir, "init.ts");
  const folder = join(paths.dir, "outside");
  writeFileSync(userInit, `export default ctx => ctx.workspaces.local(${JSON.stringify(folder)})`);
  const options = { userInit, workspaces: [] };
  const first = await started(options, paths);
  const user = client(first);
  const [local] = (await user.call("workspaces.list", {})).workspaces;
  await user.call("workspaces.update", { workspaceId: local?.id ?? "", name: "docs" });
  await first.stop();
  running.splice(running.indexOf(first), 1);

  mkdirSync(join(paths.dir, "home", "docs"));
  const again = client(await started(options, paths));
  expect((await again.call("workspaces.list", {})).workspaces.map(({ path, name }) => [path, name])).toEqual([
    [folder, "docs"],
    [join(paths.dir, "home", "docs"), "docs 2"],
  ]);
});

// spec: DMN-1714
test("a workspace not declared again does not reserve a name forever", async () => {
  const paths = testDaemonPaths();
  const userInit = join(paths.dir, "init.ts");
  writeFileSync(userInit, `export default ctx => ctx.workspaces.local(${JSON.stringify(join(paths.dir, "outside"))})`);
  const options = { userInit, workspaces: [] };
  const first = await started(options, paths);
  expect(await names(client(first))).toEqual(["outside"]);
  await first.stop();
  running.splice(running.indexOf(first), 1);

  writeFileSync(userInit, "export default ctx => {}");
  mkdirSync(join(paths.dir, "home", "outside"));
  expect(await names(client(await started(options, paths)))).toEqual(["outside"]);
});

// spec: DMN-1714
test("removing a declared workspace lasts until the next init reload", async () => {
  const paths = testDaemonPaths();
  const userInit = join(paths.dir, "init.ts");
  writeFileSync(
    userInit,
    `export default ctx => {
      ctx.workspaces.local(${JSON.stringify(join(paths.dir, "outside"))});
      ctx.methods.define("probe.change", () => { ctx.methods.define("probe.extra", () => 42); return true });
    }`,
  );
  const user = client(await started({ userInit, workspaces: [] }, paths));
  const [local] = (await user.call("workspaces.list", {})).workspaces;
  const workspaceId = local?.id ?? "";
  await user.call("workspaces.remove", { workspaceId });
  expect(await names(user)).toEqual([]);
  await user.call("user.call", { method: "probe.change", params: {} });
  expect(await user.call("user.call", { method: "probe.extra", params: {} })).toBe(42);
  expect(await names(user)).toEqual([]);
  await user.call("workspaces.reload_init", {});
  expect((await user.call("workspaces.list", {})).workspaces.map(({ id }) => id)).toEqual([workspaceId]);
});

// spec: DMN-1714
test("the user host can declare the first workspace and call workspaces.list during startup", async () => {
  const paths = testDaemonPaths();
  const userInit = join(paths.dir, "init.ts");
  writeFileSync(
    userInit,
    `export default async ctx => {
      const { workspaces } = await ctx.call("workspaces.list", {});
      if (!workspaces.length) ctx.workspaces.local(${JSON.stringify(join(paths.dir, "outside"))});
    }`,
  );
  const user = client(await started({ userInit, workspaces: [] }, paths));
  expect(await names(user)).toEqual(["outside"]);
});

// spec: DMN-1714
test("local declarations require an existing absolute directory and a user init origin", async () => {
  const paths = testDaemonPaths();
  const userInit = join(paths.dir, "init.ts");
  const init = (path: string) => `export default ctx => { ctx.workspaces.local(${JSON.stringify(path)}) }`;
  writeFileSync(userInit, init("relative"));
  const test = await started(
    { userInit, workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url) },
    paths,
  );
  const user = client(test);
  expect((await user.call("settings.get", {})).error).toContain("absolute");
  writeFileSync(userInit, init(userInit));
  await user.call("workspaces.reload_init", {});
  expect((await user.call("settings.get", {})).error).toContain("directory");
  writeFileSync(userInit, "export default () => {}");
  const config = join(paths.dir, "alpha", ".omfp");
  mkdirSync(config);
  writeFileSync(join(config, "init.ts"), init(join(paths.dir, "outside")));
  const reload = await user.call("workspaces.reload_init", {});
  expect(reload.workspaces.flatMap((w) => w.errors)[0]?.message).toContain("user's init.ts");
  expect(await names(user)).toEqual(["alpha", "beta"]);
});

// spec: DMN-930
test("a new workspace is a new folder under the workspaces root, with unique names and an optional link", async () => {
  const test = await started();
  const user = client(test);
  const home = join(test.dir, "home");
  const project = await user.call("workspaces.create", { name: "My Project!" });
  expect(project).toMatchObject({ name: "My Project!", path: join(home, "my-project"), folders: [], threadIds: [] });
  expect(lstatSync(project.path).isDirectory()).toBe(true);
  expect(await failure(user.call("workspaces.create", { name: "My Project!" }))).toMatchObject({
    error: { code: "conflict" },
  });

  const first = await user.call("workspaces.create", {});
  const second = await user.call("workspaces.create", {});
  expect([first.name, first.path, second.name, second.path]).toEqual([
    "workspace",
    join(home, "workspace"),
    "workspace 2",
    join(home, "workspace-2"),
  ]);

  const outside = join(test.dir, "outside");
  const linked = await user.call("workspaces.create", { link: outside });
  expect(linked.name).toBe("outside");
  expect(linked.folders).toEqual([{ name: "outside", path: join(linked.path, "outside"), target: outside }]);
  expect(readlinkSync(join(linked.path, "outside"))).toBe(outside);

  // A bad link is refused before anything is made.
  expect(
    await failure(user.call("workspaces.create", { name: "nope", link: join(test.dir, "missing") })),
  ).toMatchObject({
    error: { code: "bad_request" },
  });
  expect(existsSync(join(home, "nope"))).toBe(false);

  const thread = await user.call("threads.create", { workspace: { new: {} }, title: "Fresh idea" });
  const [made] = (await user.call("workspaces.list", {})).workspaces.filter(({ id }) => id === thread.workspaceId);
  expect(made).toMatchObject({ name: "Fresh idea", path: join(home, "fresh-idea"), threadIds: [thread.id] });
});

// spec: DMN-211
test("a thread whose host cannot start takes the workspace made for it along", async () => {
  const test = await started({ model: { provider: "fake", id: "fail-init" } });
  const user = client(test);
  const before = await names(user);
  expect(
    await failure(user.call("threads.create", { workspace: { new: { name: "doomed" } }, prompt: "hello" })),
  ).toMatchObject({ error: { code: "thread_failed" } });
  expect(await names(user)).toEqual(before);
  expect(existsSync(join(test.dir, "home", "doomed"))).toBe(false);
});

// spec: DMN-933
test("a workspace is renamed in place, uniquely, and keeps its name after a restart", async () => {
  const test = await started();
  const user = client(test);
  const created = await user.call("workspaces.create", { name: "first" });
  await user.call("workspaces.create", { name: "second" });
  const renamed = await user.call("workspaces.update", { workspaceId: created.id, name: "  renamed " });
  expect(renamed).toMatchObject({ name: "renamed", path: created.path });
  expect(await failure(user.call("workspaces.update", { workspaceId: created.id, name: "second" }))).toMatchObject({
    error: { code: "conflict" },
  });
  expect(await failure(user.call("workspaces.update", { workspaceId: created.id, name: " " }))).toMatchObject({
    error: { code: "bad_request" },
  });
  const again = client(await restarted(test));
  expect(await names(again)).toContain("renamed");
});

// spec: DMN-281, DMN-1271
test("workspaces are reordered and keep their places after a restart, new folders going last", async () => {
  const test = await started();
  const user = client(test);
  const [alpha, beta] = (await user.call("workspaces.list", {})).workspaces;
  const gamma = await user.call("workspaces.create", { name: "gamma" });
  expect(await names(user)).toEqual(["alpha", "beta", "gamma"]);
  await user.call("workspaces.reorder", { workspaceId: gamma.id, beforeId: alpha?.id ?? "" });
  expect(await names(user)).toEqual(["gamma", "alpha", "beta"]);
  await user.call("workspaces.reorder", { workspaceId: alpha?.id ?? "" });
  const listed = (await user.call("workspaces.list", {})).workspaces;
  expect(listed.map(({ name, position }) => [name, position])).toEqual([
    ["gamma", 0],
    ["beta", 1],
    ["alpha", 2],
  ]);
  expect(
    await failure(user.call("workspaces.reorder", { workspaceId: beta?.id ?? "", beforeId: beta?.id ?? "" })),
  ).toMatchObject({ error: { code: "bad_request" } });
  expect(await failure(user.call("workspaces.reorder", { workspaceId: "nope" }))).toMatchObject({
    error: { code: "not_found" },
  });

  mkdirSync(join(test.dir, "home", "delta"));
  const again = client(await restarted(test));
  expect(await names(again)).toEqual(["gamma", "beta", "alpha", "delta"]);
});

// spec: DMN-932
test("a rescan finds the workspace's new top-level folders and publishes them", async () => {
  const test = await started();
  const user = client(test);
  const created = await user.call("workspaces.create", { name: "scanned" });
  user.subscribe(INDEX_TOPIC);
  await until(user, "the index", (model) => model.topic(INDEX_TOPIC)?.sync.kind === "live");
  mkdirSync(join(created.path, "repo"));
  mkdirSync(join(created.path, ".hidden"));
  const rescanned = await user.call("workspaces.rescan", { workspaceId: created.id });
  expect(rescanned.folders).toEqual([{ name: "repo", path: join(created.path, "repo") }]);
  await until(user, "the published folders", (model) => model.index.workspaces.get(created.id)?.folders.length === 1);
});

// spec: DMN-931
test("removing a workspace forgets it for good and leaves its folder; one with threads is refused", async () => {
  const test = await started();
  const user = client(test);
  const busy = await user.call("workspaces.create", { name: "busy" });
  await user.call("threads.create", { workspace: { id: busy.id } });
  expect(await failure(user.call("workspaces.remove", { workspaceId: busy.id }))).toMatchObject({
    error: { code: "conflict" },
  });
  const idle = await user.call("workspaces.create", { name: "idle" });
  expect(await user.call("workspaces.remove", { workspaceId: idle.id })).toEqual({});
  expect(await names(user)).not.toContain("idle");
  expect(lstatSync(idle.path).isDirectory()).toBe(true);
  const again = client(await restarted(test));
  expect(await names(again)).toEqual(["alpha", "beta", "busy"]);
});

// spec: DMN-022, DMN-1271
test("a link that cannot be followed is skipped, in the workspaces root and in a workspace, without stopping the rest", async () => {
  const paths = testDaemonPaths();
  const home = join(paths.dir, "home");
  mkdirSync(join(home, "real"), { recursive: true });
  symlinkSync("loop", join(home, "loop"));
  symlinkSync(join(paths.dir, "missing"), join(home, "dangling"));
  const test = await started({}, paths);
  const user = client(test);
  expect(await names(user)).toEqual(["real", "alpha", "beta"]);
  const real = join(home, "real");
  mkdirSync(join(real, "repo"));
  symlinkSync("cycle", join(real, "cycle"));
  const [workspace] = (await user.call("workspaces.list", {})).workspaces.filter(({ name }) => name === "real");
  const rescanned = await user.call("workspaces.rescan", { workspaceId: workspace?.id ?? "" });
  expect(rescanned.folders).toEqual([{ name: "repo", path: join(real, "repo") }]);
});
