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

// spec: DMN-1200, DMN-1452
test("init-time calls see the tool registry before the job registry commits", async () => {
  const ws = workspace();
  ws.write(
    ws.initFile,
    `export default async (ctx) => {
      ctx.agents.tool({ name: "custom", description: "Test tool", parameters: { type: "object" }, run: () => null });
      ctx.jobs.define("service", { trigger: "service", command: "true" });
      await Promise.resolve();
      await ctx.call("threads.create", { workspace: { id: ctx.omfp.workspaceId }, tools: ["custom"] });
    };`,
  );
  const started = ws.start();
  const create = await ws.kernelCalls.next();
  expect(create).toMatchObject({ method: "threads.create", params: { tools: ["custom"] } });
  expect(ws.registry.full?.tools.map((tool) => tool.name)).toEqual(["custom"]);
  expect(ws.registry.full?.jobs).toEqual([]);
  create.answer({});
  expect(await started).toEqual({ loaded: [ws.initFile], errors: [] });
  expect(ws.registry.full?.jobs.map((job) => job.name)).toEqual(["service"]);
});

// spec: DMN-1453
test("a retained code run keeps a pending ctx.call and can call again after reload", async () => {
  const ws = workspace();
  ws.write(
    ws.initFile,
    `export default (ctx) => {
      ctx.jobs.define("service", { trigger: "service", async run({ log }) {
        const first = await ctx.call("workspaces.list", {});
        const second = await ctx.call("workspaces.list", {});
        log(first.marker + " " + second.marker);
        return "done";
      } });
    };`,
  );
  expect((await ws.start()).errors).toEqual([]);
  await ws.jobRun("service", "r1");
  const first = await ws.kernelCalls.next();
  await ws.reload();
  first.answer({ marker: "first" });
  (await ws.kernelCalls.next()).answer({ marker: "second" });
  expect(await ws.jobs.next()).toEqual({ output: { runId: "r1", text: "first second" } });
  expect(await ws.jobs.next()).toEqual({ ended: { runId: "r1", result: '"done"' } });
});

// spec: DMN-1453
test("calls from a code job reject when the run ends", async () => {
  const ws = workspace();
  ws.write(
    ws.initFile,
    `export default (ctx) => {
      let result;
      ctx.methods.define("result", () => result);
      ctx.jobs.define("code", { run() {
        result = (async () => {
          const pending = await ctx.call("workspaces.list", {}).catch((error) => error.code);
          const later = await ctx.call("workspaces.list", {}).catch((error) => error.code);
          return [pending, later];
        })();
        return result;
      } });
    };`,
  );
  expect((await ws.start()).errors).toEqual([]);
  await ws.jobRun("code", "r1");
  const pending = await ws.kernelCalls.next();
  await ws.jobStop("r1");
  expect(await ws.call("result")).toEqual(["aborted", "aborted"]);
  pending.answer({});
  expect(ws.kernelCalls.pending).toBe(0);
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
