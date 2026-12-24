// The thread host runs in a real supervised worker with a faux model loaded from a fixture module; the kernel side is
// the test: it answers `omfp_eval` and folds the host's notices with the `@omfp/core` reducer.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createEditToolDefinition, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { isObject, replay, type ThreadEvent } from "@omfp/core";
import { toolCard } from "../../../app/src/vm/tool.ts";
import { type ApprovalDecision, DECIDE_METHOD } from "../../src/agent/approval.ts";
import {
  type EvalParams,
  type EvalResult,
  type KernelCall,
  KernelMethodsForThreads,
  type ThreadInit,
  ThreadNotices,
  type ThreadReady,
} from "../../src/contracts.ts";
import { type AgentContext, AgentMethods } from "../../src/features/agents/contract.ts";
import { previewingEdit } from "../../src/pi/features/edit-preview.ts";
import { Host } from "../../src/supervisor.ts";
import { EVAL_CALL } from "../fixtures/faux-eval.ts";
import { conversationWith, decodeEvent, PiSandbox, summary, transcript } from "./support.ts";

const SCRIPT = fileURLToPath(new URL("../fixtures/faux-eval.ts", import.meta.url));

let sandbox: PiSandbox;
const hosts: Host[] = [];

beforeEach(() => {
  sandbox = new PiSandbox();
});

afterEach(() => {
  for (const host of hosts.splice(0)) host.stop();
  sandbox.dispose();
});

/** The workspace facts the kernel gives the thread of `init`: its folder, no extra `AGENTS.md`. */
function context(init: ThreadInit): AgentContext {
  return {
    threadId: init.threadId,
    workspace: { id: init.workspaceId, name: "workspace", path: init.cwd },
    agentsFiles: [],
  };
}

/** A thread host whose notices are collected; `settled` resolves at the first `agent_settled`. */
function thread(
  init: ThreadInit,
  evaluate: (params: EvalParams) => EvalResult,
  decide: (args: unknown) => unknown = () => ({ mode: "yolo", decision: "allow" }) satisfies ApprovalDecision,
) {
  const events: ThreadEvent[] = [];
  const settled = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<ThreadReady>();
  const host = new Host(
    {
      name: "thread/test",
      entry: new URL("../../src/hosts/thread.ts", import.meta.url),
      init,
      deadlineMs: 10_000,
      heartbeatMs: 1_000,
      maxRestarts: 0,
      restartWindowMs: 60_000,
    },
    {
      attach(endpoint) {
        endpoint.handle(KernelMethodsForThreads.eval, (params) => evaluate(params as EvalParams));
        // The features' kernel calls: the workspace's facts for the conventions, every tool call allowed as the
        // kernel's approvals answer without hooks, nothing stored for the rest.
        endpoint.handle(KernelMethodsForThreads.call, (params) => {
          const { method, params: input } = params as KernelCall;
          if (method === AgentMethods.context) return context(init);
          if (method === DECIDE_METHOD) {
            return decide(isObject(input) ? input.args : undefined);
          }
          return null;
        });
        endpoint.onNotice(ThreadNotices.event, (payload) => {
          const event = payload as ThreadEvent;
          events.push(event);
          if (event.kind === "pi" && event.event.type === "agent_settled") settled.resolve();
        });
      },
      started: (value) => ready.resolve(value as ThreadReady),
    },
  );
  hosts.push(host);
  return { host, events, settled: settled.promise, ready: ready.promise };
}

const EXPECTED = [
  "user: What is 1 + 1?",
  `assistant: Let me check. | call omfp_eval ${JSON.stringify(EVAL_CALL)}`,
  "toolResult: 2 from the workspace",
  "assistant: The answer is 2 from the workspace.",
];

test("a prompt runs in the host, its eval reaches the kernel, and a new host resumes the session", async () => {
  const init = sandbox.init(SCRIPT);
  const evals: EvalParams[] = [];
  const first = thread(init, (params) => {
    evals.push(params);
    return { output: "2 from the workspace" };
  });
  await first.host.start();
  const ready = await first.ready;
  expect(ready.resumed).toBe(false);
  // The history comes first; the features may add events of their own before `init` answers.
  expect(first.events[0]).toEqual({
    kind: "history",
    session: { session_id: ready.sessionId, session_file: ready.sessionFile, resumed: false },
    messages: [],
  });

  const accepted = await conversationWith(first.host).say({ text: "What is 1 + 1?", when: "alone" });
  expect(typeof accepted.promptId).toBe("string");
  await first.settled;
  for (const event of first.events) decodeEvent(event);
  expect(evals).toEqual([EVAL_CALL]);
  const state = replay(first.events);
  expect(transcript(state)).toEqual(EXPECTED);
  expect(state.settled).toBe(true);
  expect(state.notices).toEqual([]);
  expect(state.tools.map(({ tool_name, status }) => ({ tool_name, status }))).toEqual([
    { tool_name: "omfp_eval", status: "succeeded" },
  ]);
  first.host.stop();

  const second = thread(init, () => ({ output: "unused" }));
  await second.host.start();
  expect(await second.ready).toEqual({ ...ready, resumed: true });
  const [history, ...rest] = second.events;
  // Nothing of pi's runs again on a resume: the rest is the features' own (the slash commands).
  expect(rest.filter((event) => event.kind === "pi")).toEqual([]);
  if (history?.kind !== "history") throw new Error("the host sent no history");
  decodeEvent(history);
  expect(history.session).toEqual({ session_id: ready.sessionId, session_file: ready.sessionFile, resumed: true });
  expect(summary(history.messages)).toEqual(EXPECTED);
});

// spec: DMN-955
test("a malformed read-only exception cannot let a Pi tool reach the workspace", async () => {
  const calls: EvalParams[] = [];
  const run = thread(
    sandbox.init(SCRIPT),
    (params) => {
      calls.push(params);
      return { output: "unexpected" };
    },
    () => ({ mode: "always-ask", decision: "allow", readOnly: "false" }),
  );
  await run.host.start();
  await conversationWith(run.host).say({ text: "What is 1 + 1?", when: "alone" });
  await run.settled;
  expect(calls).toEqual([]);
  expect(transcript(replay(run.events)).join("\n")).toContain("Denied: no valid approval was received");
});

// spec: UI-055
test("pi edit previews the same bytes as its result even if the file is saved at preview time", async () => {
  const { cwd } = sandbox.init(SCRIPT);
  const ctx = { cwd } as ExtensionToolContext;
  const path = "plan.txt";
  const file = join(cwd, path);
  const saved = join(cwd, "saved.txt");
  const original = "\uFEFFstep one\r\nkeep me\n";
  const input = { path, edits: [{ oldText: "one", newText: "two" }] };
  writeFileSync(file, original);
  const native = await createEditToolDefinition(cwd).execute("native", input, undefined, undefined, ctx);
  const expectedContent = readFileSync(file, "utf8");
  writeFileSync(file, original);
  writeFileSync(saved, "step one\nnew context\n");

  const previews: unknown[] = [];
  const contentsAtPreview: string[] = [];
  const result = await previewingEdit(cwd).execute(
    "preview",
    input,
    undefined,
    (update) => {
      previews.push(update.details);
      contentsAtPreview.push(readFileSync(file, "utf8"));
      // Make an atomic editor save, deterministically between preview and completion.
      renameSync(saved, file);
    },
    ctx,
  );
  expect(contentsAtPreview).toEqual([original]);
  expect(native.details?.diff).toContain("+1 step two");
  expect(previews).toEqual([
    { editPreview: { diff: native.details?.diff, firstChangedLine: native.details?.firstChangedLine } },
  ]);
  expect(result).toEqual(native);
  expect(readFileSync(file, "utf8")).toBe(expectedContent);
  expect(expectedContent).toBe("\uFEFFstep two\r\nkeep me\n");
});

// spec: UI-055
test("pi edit with a preview picks the same file as pi's own: a dangling link named as written wins", async () => {
  const { cwd } = sandbox.init(SCRIPT);
  const ctx = { cwd } as ExtensionToolContext;
  // A curly apostrophe is another spelling pi tries for a straight one.
  writeFileSync(join(cwd, "a\u2019b.txt"), "step one\n");
  symlinkSync(join(cwd, "missing.txt"), join(cwd, "a'b.txt"));
  const input = { path: "a'b.txt", edits: [{ oldText: "one", newText: "two" }] };
  const failure = (run: Promise<unknown>) => run.then(String, (error: unknown) => String(error));
  const native = await failure(createEditToolDefinition(cwd).execute("native", input, undefined, undefined, ctx));
  expect(native).toBe("Error: Could not edit file: a'b.txt. Error code: ENOENT.");
  expect(await failure(previewingEdit(cwd).execute("preview", input, undefined, () => {}, ctx))).toBe(native);
  expect(readFileSync(join(cwd, "a\u2019b.txt"), "utf8")).toBe("step one\n");
});

// spec: UI-055
test("pi edit skips preview when already canceled and skips writing when canceled at preview time", async () => {
  const { cwd } = sandbox.init(SCRIPT);
  const file = join(cwd, "plan.txt");
  writeFileSync(file, "step one\n");
  const tool = previewingEdit(cwd);
  const input = { path: "plan.txt", edits: [{ oldText: "one", newText: "two" }] };
  const ctx = { cwd } as ExtensionToolContext;
  const previews: unknown[] = [];
  await expect(
    tool.execute("already-aborted", input, AbortSignal.abort(), (update) => previews.push(update), ctx),
  ).rejects.toThrow("Operation aborted");
  expect(previews).toEqual([]);

  const controller = new AbortController();
  await expect(
    tool.execute("abort-at-preview", input, controller.signal, () => controller.abort(), ctx),
  ).rejects.toThrow("Operation aborted");
  expect(readFileSync(file, "utf8")).toBe("step one\n");
});

// spec: UI-055
test("pi edit calls preview a diff or matching error in their live card before settling", async () => {
  const script = fileURLToPath(new URL("../agents/faux-tools.ts", import.meta.url));
  const init = sandbox.init(script);
  const localFile = join(init.localDir, "plan.txt");
  await Bun.write(localFile, "\uFEFFstep one\r\nkeep me\r\n");
  const invalidFile = join(init.cwd, "duplicate.txt");
  writeFileSync(invalidFile, "needle\nneedle\n");
  const replacement = { oldText: "one", newText: "two" };
  const deniedPath = "denied.txt";
  const deniedFile = join(init.cwd, deniedPath);
  writeFileSync(deniedFile, "step one\n");
  const run = thread(
    init,
    () => ({ output: "unused" }),
    (args) =>
      ({
        mode: "yolo",
        decision: isObject(args) && args.path === deniedPath ? "deny" : "allow",
      }) satisfies ApprovalDecision,
  );
  await run.host.start();
  await run.ready;
  await conversationWith(run.host).say({
    when: "alone",
    text: JSON.stringify({
      calls: [
        { name: "edit", args: { path: "local://plan.txt", edits: [replacement] } },
        { name: "edit", args: { path: "duplicate.txt", edits: [{ oldText: "needle", newText: "stitch" }] } },
        // pi normally queues these together; this call must preview and replace the first call's text.
        { name: "edit", args: { path: localFile, edits: [{ oldText: "two", newText: "three" }] } },
        { name: "edit", args: { path: deniedPath, edits: [replacement] } },
      ],
    }),
  });
  await run.settled;
  const previews = run.events.flatMap((event, index) => {
    if (event.kind !== "pi" || event.event.type !== "tool_execution_update" || event.event.toolName !== "edit") {
      return [];
    }
    const { toolCallId } = event.event;
    const before = replay(run.events.slice(0, index));
    const waiting = before.tools.find((candidate) => candidate.tool_call_id === toolCallId);
    expect(toolCard(toolCallId, undefined, waiting, undefined, undefined).view).toMatchObject({
      kind: "edit",
      input: expect.stringContaining("oldText"),
      preview: [],
    });
    const state = replay(run.events.slice(0, index + 1));
    const tool = state.tools.find((candidate) => candidate.tool_call_id === toolCallId);
    return [toolCard(toolCallId, undefined, tool, undefined, undefined)];
  });
  const changed = [
    { kind: "del", text: "step one", oldLine: 1 },
    { kind: "add", text: "step two", newLine: 1 },
    { kind: "context", text: "keep me", newLine: 2 },
  ];
  expect(previews).toHaveLength(3);
  const nextChange = [
    { kind: "del", text: "step two", oldLine: 1 },
    { kind: "add", text: "step three", newLine: 1 },
    { kind: "context", text: "keep me", newLine: 2 },
  ];
  expect(previews).toContainEqual(
    expect.objectContaining({
      status: "running",
      view: expect.objectContaining({
        kind: "edit",
        path: localFile,
        preview: [expect.objectContaining({ path: localFile, diff: nextChange })],
      }),
    }),
  );
  expect(previews).toContainEqual(
    expect.objectContaining({
      status: "running",
      view: expect.objectContaining({
        kind: "edit",
        path: "local://plan.txt",
        preview: [expect.objectContaining({ path: "local://plan.txt", diff: changed })],
      }),
    }),
  );
  expect(previews).toContainEqual(
    expect.objectContaining({
      status: "running",
      view: expect.objectContaining({
        kind: "edit",
        path: "duplicate.txt",
        preview: [expect.objectContaining({ path: "duplicate.txt", error: expect.stringContaining("must be unique") })],
      }),
    }),
  );
  const settled = replay(run.events);
  const cards = settled.tools.map((tool) => toolCard(tool.tool_call_id, undefined, tool, undefined, undefined));
  expect(cards).toContainEqual(
    expect.objectContaining({
      status: "succeeded",
      view: expect.objectContaining({ kind: "edit", path: "local://plan.txt", preview: [], diff: changed }),
    }),
  );
  expect(cards).toContainEqual(
    expect.objectContaining({
      status: "failed",
      result: expect.stringContaining("must be unique"),
      view: expect.objectContaining({ kind: "edit", path: "duplicate.txt", preview: [] }),
    }),
  );
  expect(readFileSync(localFile, "utf8")).toBe("\uFEFFstep three\r\nkeep me\r\n");
  expect(cards).toContainEqual(
    expect.objectContaining({
      status: "failed",
      result: expect.stringContaining("Denied"),
      view: expect.objectContaining({ kind: "edit", path: deniedPath, preview: [] }),
    }),
  );
  expect(readFileSync(invalidFile, "utf8")).toBe("needle\nneedle\n");
  expect(readFileSync(deniedFile, "utf8")).toBe("step one\n");
});
