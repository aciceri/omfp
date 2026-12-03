// `ctx.call` in the workspace host, with the test as the kernel: each `kernel.call` of the host waits until the test
// answers it, so a call can be kept in flight while its plugin is disposed.

import { expect, test } from "bun:test";
import { rejection, useWorkspaces } from "./harness.ts";

const workspace = useWorkspaces();

// spec: DMN-1200
test("an init file calls a daemon method at startup and gets its result, or its error code", async () => {
  const ws = workspace();
  ws.write(
    ws.initFile,
    [
      `import type { Context } from "@omfp/daemon/workspace";`,
      `export default async (ctx: Context) => {`,
      `  const { workspaces } = await ctx.call("workspaces.list", {});`,
      `  const refused = await ctx.call("threads.archive", { threadId: "nope" }).catch((error) => error.code);`,
      `  ctx.methods.define("seen", () => [workspaces.map((w) => w.name), refused]);`,
      `};`,
    ].join("\n"),
  );
  const started = ws.start();
  const list = await ws.kernelCalls.next();
  expect(list).toMatchObject({ method: "workspaces.list", params: {} });
  list.answer({ workspaces: [{ name: "alpha" }, { name: "beta" }] });
  const archive = await ws.kernelCalls.next();
  expect(archive).toMatchObject({ method: "threads.archive", params: { threadId: "nope" } });
  archive.fail("not_found", "no thread nope");
  expect(await started).toEqual({ loaded: [ws.initFile], errors: [] });
  expect(await ws.call("seen")).toEqual([["alpha", "beta"], "not_found"]);
});

// spec: DMN-1202
test("a call in flight when its eval is replaced rejects, and what followed it never runs", async () => {
  const ws = workspace();
  await ws.start();
  const first = rejection(
    ws.eval(
      `const answer = await ctx.call("threads.list", {}); ctx.methods.define("leak", () => answer); return "first";`,
      "x",
    ),
  );
  const call = await ws.kernelCalls.next();
  expect(await ws.eval(`ctx.methods.define("kept", () => "second"); return "second";`, "x")).toEqual({
    output: '"second"',
  });
  const failure = await first;
  expect(failure.code).toBe("eval_failed");
  expect(failure.message).toContain("disposed");
  call.answer({ threads: [] });

  expect(await ws.call("kept")).toBe("second");
  expect((await rejection(ws.call("leak"))).code).toBe("not_found");
  expect(ws.registry.full?.methods).toEqual([{ name: "kept", origin: "eval:x" }]);
});

// spec: DMN-1202
test("a disposed plugin's ctx.call rejects without reaching the daemon", async () => {
  const ws = workspace();
  await ws.start();
  await ws.eval(`globalThis.kept = ctx;`, "keep");
  await ws.eval(`return 1;`, "keep");
  expect(await ws.eval(`return await globalThis.kept.call("threads.list", {}).catch((error) => error.code);`)).toEqual({
    output: '"disposed"',
  });
  expect(ws.kernelCalls.pending).toBe(0);
});
