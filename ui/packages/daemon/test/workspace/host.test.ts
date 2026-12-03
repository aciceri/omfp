// The workspace host runs in a real worker under the real supervisor, on a temporary workspace folder; declarations
// are awaited through the host's own `workspace.registry` notices, restarts through the supervisor's hooks.

import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { HOST_RESTARTED } from "../../src/supervisor.ts";
import { rejection, useWorkspaces } from "./harness.ts";

const workspace = useWorkspaces();

test("the workspace init file's methods answer workspace.call", async () => {
  const ws = workspace();
  mkdirSync(dirname(ws.initFile), { recursive: true });
  copyFileSync(new URL("./fixtures/init.ts", import.meta.url), ws.initFile);
  expect(await ws.start()).toEqual({ loaded: [ws.initFile], errors: [] });
  expect(await ws.registry.until({ folder: ws.initFile, hello: ws.initFile })).toBeDefined();
  expect(await ws.call("hello", { name: "Ada" })).toBe("hello Ada from ws-1");
  expect(await ws.call("folder")).toBe(ws.path);
  const missing = await rejection(ws.call("nope"));
  expect(missing.code).toBe("not_found");
});

test("editing init.ts does nothing until a reload, which replaces its methods", async () => {
  const ws = workspace();
  ws.write(ws.initFile, `export default (ctx) => { ctx.methods.define("old", () => "old"); };`);
  await ws.start();
  await ws.registry.until({ old: ws.initFile });
  expect(await ws.call("old")).toBe("old");

  ws.write(ws.initFile, `export default (ctx) => { ctx.methods.define("new", (n) => n + 1); };`);
  expect(await ws.call("old")).toBe("old");
  expect(await ws.reload()).toEqual({ loaded: [ws.initFile], errors: [] });
  await ws.registry.until({ new: ws.initFile });
  expect((await rejection(ws.call("old"))).code).toBe("not_found");
  expect(await ws.call("new", 41)).toBe(42);
});

test("the user init loads first, the workspace init overrides it, and removing the override brings it back", async () => {
  const ws = workspace();
  ws.write(
    ws.userInit,
    [
      `import type { Context } from "@omfp/daemon/workspace";`,
      `export default {`,
      `  apply(ctx: Context) {`,
      `    ctx.methods.define("who", () => "user");`,
      `    ctx.methods.define("id", () => ctx.omfp.workspaceId);`,
      `  },`,
      `};`,
    ].join("\n"),
  );
  ws.write(ws.initFile, `export default (ctx) => { ctx.methods.define("who", () => "workspace"); };`);
  expect(await ws.start({ userInit: true })).toEqual({ loaded: [ws.userInit, ws.initFile], errors: [] });
  await ws.registry.until({ id: ws.userInit, who: ws.initFile });
  expect(await ws.call("who")).toBe("workspace");
  expect(await ws.call("id")).toBe("ws-1");

  rmSync(ws.initFile);
  expect(await ws.reload()).toEqual({ loaded: [ws.userInit], errors: [] });
  await ws.registry.until({ id: ws.userInit, who: ws.userInit });
  expect(await ws.call("who")).toBe("user");
});

test("a named eval replaces the earlier eval of that name and all it registered", async () => {
  const ws = workspace();
  await ws.start();
  const first = `ctx.methods.define("tool", () => 1); ctx.methods.define("extra", () => "x"); return "first";`;
  expect(await ws.eval(first, "tool")).toEqual({ output: '"first"' });
  await ws.registry.until({ extra: "eval:tool", tool: "eval:tool" });
  expect(await ws.call("tool")).toBe(1);

  const second = `const value: number = 2; ctx.methods.define("tool", () => value); return { value };`;
  expect(await ws.eval(second, "tool")).toEqual({ output: "{\n  value: 2,\n}" });
  await ws.registry.until({ tool: "eval:tool" });
  expect(await ws.call("tool")).toBe(2);
  expect((await rejection(ws.call("extra"))).code).toBe("not_found");
});

test("of two evals of one name sent together, only the later one's registrations remain", async () => {
  const ws = workspace();
  await ws.start();
  // The earlier eval's disposal waits for `release`, called after both evals were sent: the second eval arrives while
  // the first one is still replacing it.
  await ws.eval(
    `const gate = Promise.withResolvers(); globalThis.gate = gate; ctx.methods.define("release", () => gate.resolve());`,
    "gate",
  );
  await ws.eval(`ctx.methods.define("old", () => "old"); ctx.effect(() => () => globalThis.gate.promise);`, "x");
  const first = ws.eval(`ctx.methods.define("a", () => "a"); ctx.methods.define("shared", () => 1);`, "x");
  const second = ws.eval(`ctx.methods.define("b", () => "b"); ctx.methods.define("shared", () => 2); return 2;`, "x");
  await ws.call("release");
  await Promise.allSettled([first]);
  expect(await second).toEqual({ output: "2" });
  expect((await rejection(ws.call("a"))).code).toBe("not_found");
  expect(await ws.call("shared")).toBe(2);
  await ws.registry.until({ b: "eval:x", release: "eval:gate", shared: "eval:x" });
});

test("an eval that does not parse fails with its line and keeps the earlier eval of its name", async () => {
  const ws = workspace();
  await ws.start();
  await ws.eval(`ctx.methods.define("kept", () => "kept");`, "e");
  const failure = await rejection(ws.eval("const ok = 1;\nconst = ;", "e"));
  expect(failure.code).toBe("eval_failed");
  expect(failure.message).toContain("eval:e:2:");
  expect(await ws.call("kept")).toBe("kept");
});

test("a synchronous endless loop in an eval times out and the host keeps its state", async () => {
  const ws = workspace();
  ws.write(ws.initFile, `export default (ctx) => { ctx.methods.define("alive", () => "yes"); };`);
  await ws.start();
  await ws.eval(`ctx.methods.define("before", () => "still here");`, "before");

  const failure = await rejection(ws.eval("for (;;) {}", "spin"));
  expect(failure.code).toBe("eval_failed");
  expect(failure.message).toContain("timed out");
  expect(await ws.call("alive")).toBe("yes");
  expect(await ws.call("before")).toBe("still here");
  expect(ws.exits.pending).toBe(0);
});

test("a loop after an await restarts the host: init.ts methods come back, eval definitions are gone", async () => {
  const ws = workspace();
  ws.write(ws.initFile, `export default (ctx) => { ctx.methods.define("alive", () => "yes"); };`);
  await ws.start({ deadlineMs: 1000 });
  await ws.eval(`ctx.methods.define("transient", () => 1);`, "transient");
  await ws.registry.until({ alive: ws.initFile, transient: "eval:transient" });

  const stuck = ws.eval("await Promise.resolve(); for (;;) {}", "hang", 60_000);
  expect((await ws.exits.next()).reason).toBe("deadline");
  expect((await rejection(stuck)).code).toBe(HOST_RESTARTED);
  expect(await ws.starts.next()).toEqual({ loaded: [ws.initFile], errors: [] });
  await ws.registry.until({ alive: ws.initFile });
  expect(await ws.call("alive")).toBe("yes");
  expect((await rejection(ws.call("transient"))).code).toBe("not_found");
}, 15_000);

test("an init.ts with a syntax error is reported with its position and the host keeps running", async () => {
  const ws = workspace();
  ws.write(ws.initFile, "export default (ctx) => {\n  const = ;\n};");
  const ready = await ws.start();
  expect(ready.loaded).toEqual([]);
  expect(ready.errors.map((error) => error.file)).toEqual([ws.initFile]);
  expect(ready.errors[0]?.message).toContain(`${ws.initFile}:2:`);
  await ws.registry.when((registry) => Bun.deepEquals(registry.errors, ready.errors));
  expect(await ws.eval("return 1 + 1;")).toEqual({ output: "2" });

  ws.write(ws.initFile, `export default (ctx) => { ctx.methods.define("fixed", () => true); };`);
  expect((await ws.reload()).errors).toEqual([]);
  await ws.registry.when((registry) => registry.errors.length === 0 && registry.methods.length === 1);
  expect(await ws.call("fixed")).toBe(true);
});

test("an init file that returns what ctx.plugin returns loads, its child plugin included", async () => {
  const ws = workspace();
  ws.write(
    ws.initFile,
    `export default (ctx) => ctx.plugin({ apply: (child) => { child.methods.define("child", () => "child"); } });`,
  );
  expect(await ws.start()).toEqual({ loaded: [ws.initFile], errors: [] });
  expect(await ws.call("child")).toBe("child");
});

test("an async init file is awaited: what it declares after an await counts, what it throws is its error", async () => {
  const ws = workspace();
  ws.write(ws.initFile, `export default async (ctx) => { await null; ctx.methods.define("late", () => "late"); };`);
  expect(await ws.start()).toEqual({ loaded: [ws.initFile], errors: [] });
  expect(await ws.call("late")).toBe("late");

  ws.write(ws.initFile, `export default async () => { await null; throw new Error("late boom"); };`);
  const failed = await ws.reload();
  expect(failed.errors.map((error) => error.file)).toEqual([ws.initFile]);
  expect(failed.errors[0]?.message).toContain("late boom");
});

test("a disposer an init file returns runs when the file reloads", async () => {
  const ws = workspace();
  ws.write(
    ws.initFile,
    [
      `const state = globalThis as { disposed?: number };`,
      `export default (ctx) => {`,
      `  ctx.methods.define("disposed", () => state.disposed ?? 0);`,
      `  return () => { state.disposed = (state.disposed ?? 0) + 1; };`,
      `};`,
    ].join("\n"),
  );
  await ws.start();
  expect(await ws.call("disposed")).toBe(0);
  await ws.reload();
  expect(await ws.call("disposed")).toBe(1);
});
