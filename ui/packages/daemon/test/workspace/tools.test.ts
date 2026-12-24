// Agent tools declared by init files and evals (`ctx.agents.tool`), in the workspace host alone: what the registry
// lists, a run with its partial results, failures, cancels (before and during a run), names that are refused and
// the tools an eval takes with it when it is replaced.

import { expect, test } from "bun:test";
import type { ToolRun } from "../../src/contracts.ts";
import { rejection, useWorkspaces, type Workspace } from "./harness.ts";

const workspace = useWorkspaces();

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const INIT = `
export default (ctx) => {
  ctx.agents.tool({
    name: "greet",
    label: "Greet",
    description: "Greets someone.",
    parameters: { type: "object", properties: { who: { type: "string" } }, required: ["who"] },
    readOnly: true,
    async run({ who }, call) {
      call.update({ content: [{ type: "text", text: "thinking" }] });
      return {
        content: [{ type: "text", text: "hello " + who + " from " + call.threadId + "/" + call.toolCallId }, { type: "image", data: "${PNG}", mimeType: "image/png" }],
        details: { who },
      };
    },
  });
  ctx.agents.tool({
    name: "wait_abort",
    description: "Runs until cancelled.",
    parameters: { type: "object", properties: {} },
    run: (_args, { signal, update }) => new Promise((_resolve, reject) => {
      update({ content: [{ type: "text", text: "started" }] });
      signal.addEventListener("abort", () => {
        globalThis.cancelled = (globalThis.cancelled ?? 0) + 1;
        update({ content: [{ type: "text", text: "too late" }] });
        reject(new Error("stopped"));
      });
    }),
  });
  ctx.agents.tool({ name: "boom", description: "Throws.", parameters: { type: "object" }, run() { throw new Error("it broke"); } });
  ctx.agents.tool({ name: "odd", description: "Answers no result.", parameters: { type: "object" }, run: () => "text" });
  ctx.agents.tool({
    name: "pick",
    description: "Peeks or pokes.",
    parameters: { type: "object", properties: { mode: { type: "string" } } },
    readOnly: ({ mode }) => {
      if (mode === "broken") throw new Error("cannot tell");
      return mode === "peek";
    },
    run: () => ({ content: [] }),
  });
  ctx.methods.define("cancelled", () => globalThis.cancelled ?? 0);
};
`;

function run(name: string, runId: string, args: unknown = {}): ToolRun {
  return { runId, name, threadId: "t-1", toolCallId: `call-${runId}`, args };
}

async function declared(ws: Workspace): Promise<void> {
  ws.write(ws.initFile, INIT);
  expect((await ws.start()).errors).toEqual([]);
  await ws.registry.when((registry) => registry.tools.length === 5);
}

// spec: DMN-1739
test("only a successful staged plugin with the current activation can replace live handlers", async () => {
  const ws = workspace();
  await declared(ws);
  const initial = (await ws.toolCatalog()).activation;
  const board = (v: number) =>
    `ctx.methods.define("board",()=>${v});ctx.agents.tool({name:"recheck",description:"Recheck",parameters:{type:"object"},run:()=>({content:[]})});`;
  const install = await ws.stage("panel", board(1), initial);
  expect((await rejection(ws.call("board"))).code).toBe("not_found");
  expect((await ws.toolCatalog()).activation).toBe(initial);
  const first = await ws.activate(install);
  expect(first.activation).not.toBe(initial);
  expect(await ws.call("board")).toBe(1);
  expect((await rejection(ws.activate(install))).code).toBe("conflict");
  for (const bad of [
    `${board(2)}throw new Error("broken");`,
    `${board(2)}await ctx.call("workspace.call",{});`,
    `${board(2)}ctx.agents.tool({name:"bad tool"});`,
  ]) {
    expect((await rejection(ws.stage("panel", bad, first.activation))).code).toBe("eval_failed");
    expect(await ws.call("board")).toBe(1);
    expect((await ws.toolCatalog()).activation).toBe(first.activation);
  }
  const left = await ws.stage("panel", board(3), first.activation);
  const right = await ws.stage("panel", board(4), first.activation);
  const winner = await ws.activate(right);
  expect((await rejection(ws.activate(left))).code).toBe("conflict");
  expect(await ws.call("board")).toBe(4);
  const empty = await ws.stage("panel", "return 0", winner.activation);
  await ws.activate(empty);
  expect((await rejection(ws.call("board"))).code).toBe("not_found");
  expect((await ws.toolCatalog()).tools.some((t) => t.name === "recheck")).toBe(false);
});

// spec: DMN-1736
test("tool discovery, schema and activation survive a live edit, including replacing the same body twice", async () => {
  const ws = workspace();
  await declared(ws);
  const { activation, tools } = await ws.toolCatalog();
  expect(tools.find((t) => t.name === "greet")?.parameters).toHaveProperty("required", ["who"]);
  const request = { ...run("greet", "first", { who: "Ada" }), activation };
  expect(await ws.toolRun(request)).toMatchObject({ details: { who: "Ada" } });
  expect((await rejection(ws.toolRun({ ...request, args: { who: 1 } }))).code).toBe("bad_request");
  const change =
    'ctx.agents.tool({name:"greet",description:"new",parameters:{type:"object"},run(){globalThis.called=true;return {content:[]}}})';
  await ws.eval(change, "rule");
  const next = await ws.toolCatalog();
  expect(next.activation).not.toBe(activation);
  expect((await rejection(ws.toolRun(request))).code).toBe("conflict");
  await ws.eval(change, "rule");
  expect((await rejection(ws.toolRun({ ...request, activation: next.activation }))).code).toBe("conflict");
  await ws.eval("return 1", "rule");
  expect((await rejection(ws.toolRun(request))).code).toBe("conflict");
  expect(await ws.eval("return globalThis.called??false")).toMatchObject({ output: "false" });
  expect(await ws.toolRun({ ...request, activation: (await ws.toolCatalog()).activation })).toMatchObject({
    details: { who: "Ada" },
  });
});

// spec: DMN-1210
test("the registry lists each tool's declaration, without its code", async () => {
  const ws = workspace();
  await declared(ws);
  expect(ws.registry.full?.tools.find((tool) => tool.name === "greet")).toEqual({
    name: "greet",
    label: "Greet",
    description: "Greets someone.",
    parameters: { type: "object", properties: { who: { type: "string" } }, required: ["who"] },
    readOnly: true,
    origin: ws.initFile,
  });
  expect(ws.registry.full?.tools.find((tool) => tool.name === "boom")).toMatchObject({
    label: "boom",
    readOnly: false,
  });
});

// spec: DMN-1211
test("a run answers its result after its partial results; a throw or a wrong result fails it", async () => {
  const ws = workspace();
  await declared(ws);
  expect(await ws.toolRun(run("greet", "r1", { who: "Ada" }))).toEqual({
    content: [
      { type: "text", text: "hello Ada from t-1/call-r1" },
      { type: "image", data: PNG, mimeType: "image/png" },
    ],
    details: { who: "Ada" },
  });
  expect(await ws.toolUpdates.next()).toEqual({
    runId: "r1",
    partial: { content: [{ type: "text", text: "thinking" }] },
  });

  const thrown = await rejection(ws.toolRun(run("boom", "r2")));
  expect([thrown.code, thrown.message]).toEqual(["tool_failed", "it broke"]);
  expect((await rejection(ws.toolRun(run("odd", "r3")))).message).toContain("odd answered: expected { content");
  expect((await rejection(ws.toolRun(run("missing", "r4")))).code).toBe("not_found");
});

// spec: DMN-1211
test("a cancel aborts the run's signal and fails it at once; one before the run keeps it from running", async () => {
  const ws = workspace();
  await declared(ws);
  const running = rejection(ws.toolRun(run("wait_abort", "r1")));
  expect((await ws.toolUpdates.next()).runId).toBe("r1");
  expect(await ws.toolCancel("r1")).toBeNull();
  expect(await running).toMatchObject({ code: "aborted", message: "wait_abort was cancelled" });
  expect(await ws.call("cancelled")).toBe(1);

  expect(await ws.toolCancel("r2")).toBeNull();
  expect(await rejection(ws.toolRun(run("wait_abort", "r2")))).toMatchObject({
    code: "aborted",
    message: "wait_abort was cancelled before it ran",
  });
  expect(await ws.call("cancelled")).toBe(1);

  await ws.toolRun(run("greet", "r3", { who: "Ada" }));
  // The cancelled run's last update never crossed the host boundary.
  expect((await ws.toolUpdates.next()).runId).toBe("r3");
});

// spec: DMN-1214
test("a readOnly function is listed as per-call and tells each call; one that throws says no", async () => {
  const ws = workspace();
  await declared(ws);
  expect(ws.registry.full?.tools.find((tool) => tool.name === "pick")?.readOnly).toBe("per-call");
  expect(await ws.toolReadOnly("pick", { mode: "peek" })).toBe(true);
  expect(await ws.toolReadOnly("pick", { mode: "poke" })).toBe(false);
  expect(await ws.toolReadOnly("pick", { mode: "broken" })).toBe(false);
  expect(await ws.toolReadOnly("greet", {})).toBe(false);
  expect(await ws.toolReadOnly("missing", {})).toBe(false);
});

// spec: DMN-1212
test("a built-in tool's name, an MCP name or a malformed declaration fails the declaring file", async () => {
  const ws = workspace();
  ws.write(
    ws.initFile,
    `export default (ctx) => ctx.agents.tool({ name: "bash", description: "x", parameters: {}, run: () => null });`,
  );
  const ready = await ws.start();
  expect(ready.errors[0]?.message).toContain("agents.tool(bash): `bash` is a built-in tool's name");
  for (const [code, message] of [
    [`ctx.agents.tool({ name: "mcp__x__y", description: "x", parameters: {}, run() {} });`, "a built-in tool's name"],
    [`ctx.agents.tool({ name: "has space", description: "x", parameters: {}, run() {} });`, "the name must be"],
    [`ctx.agents.tool({ name: "fine", parameters: {}, run() {} });`, "expected a description"],
    [`ctx.agents.tool({ name: "fine", description: "x", parameters: { f() {} }, run() {} });`, "not plain data"],
  ] as const) {
    expect((await rejection(ws.eval(code))).message).toContain(message);
  }
  expect(ws.registry.full?.tools).toEqual([]);
});

// spec: DMN-1213
test("replacing an eval removes its tool and aborts its running calls", async () => {
  const ws = workspace();
  await ws.start();
  const tool = `ctx.agents.tool({ name: "live", description: "x", parameters: { type: "object" },
    run: (_args, { signal, update }) => new Promise((resolve) => {
      update({ content: [{ type: "text", text: "started" }] });
      signal.addEventListener("abort", resolve);
    }) });`;
  await ws.eval(tool, "tools");
  await ws.registry.when((registry) => registry.tools.some((declared) => declared.name === "live"));
  const running = rejection(ws.toolRun(run("live", "r1")));
  expect((await ws.toolUpdates.next()).runId).toBe("r1");
  await ws.eval("return 1;", "tools");
  expect((await running).code).toBe("aborted");
  expect((await ws.registry.when((registry) => registry.tools.length === 0)).tools).toEqual([]);
  expect((await rejection(ws.toolRun(run("live", "r2")))).code).toBe("not_found");
});
