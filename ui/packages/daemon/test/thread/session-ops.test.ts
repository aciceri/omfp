// A real pi session runs the host's session operations with a faux model, temporary resources and persisted history.

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { AvailableSlashCommand, ThreadEvent } from "@omfp/core";
import { Sessions } from "../../src/agent/operations.ts";
import { asking } from "../../src/capability.ts";
import type { ThreadHostContext } from "../../src/pi/feature.ts";
import { noteQueued, sessionOps, stop } from "../../src/pi/features/session-ops.ts";
import { bindThreadSession, createThreadSession } from "../../src/pi/session.ts";
import { Endpoint } from "../../src/rpc.ts";
import { AgentTelemetry } from "../../src/telemetry/agent.ts";
import { PiSandbox } from "./support.ts";

const SCRIPT = fileURLToPath(new URL("../threads/faux-ops.ts", import.meta.url));
let sandbox: PiSandbox;
const sessions = new Set<AgentSession>();

beforeEach(() => {
  sandbox = new PiSandbox();
});

afterEach(() => {
  for (const session of sessions) session.dispose();
  sessions.clear();
  sandbox.dispose();
});

async function start() {
  const init = sandbox.init(SCRIPT);
  const kernel: Endpoint = new Endpoint({ postMessage: (message) => queueMicrotask(() => endpoint.receive(message)) });
  const endpoint: Endpoint = new Endpoint({ postMessage: (message) => queueMicrotask(() => kernel.receive(message)) });
  const events: ThreadEvent[] = [];
  const host: ThreadHostContext = {
    init,
    endpoint,
    emit: (event) => events.push(event),
    callKernel: () => Promise.reject(new Error("no kernel.call here")),
    session: () => session,
    telemetry: new AgentTelemetry(
      init,
      () => undefined,
      () => [],
    ),
  };
  const { session, ready } = await createThreadSession(host, [sessionOps]);
  sessions.add(session);
  await bindThreadSession(session, (error) => {
    throw new Error(error.error);
  });
  sessionOps.attach?.(host);
  return { session, ready, events, call: asking(Sessions, (method, params) => kernel.call(method, params)) };
}

// spec: DMN-1653, DMN-1070
test("a successful title completion is counted once after reopening, without adding a transcript message", async () => {
  const { session, call } = await start();
  await session.prompt("hello");
  const before = await call.facts(null);
  const messages = session.messages.filter(({ role }) => role !== "system");
  expect(before.messageCount).toBe(2);
  const usage = {
    input: 20,
    output: 4,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 24,
    cost: { input: 0.125, output: 0.25, cacheRead: 0, cacheWrite: 0, total: 0.375 },
  };
  // Pi's faux provider replaces cost with zero; give the completion boundary a deterministic charged reply.
  const complete = spyOn(session.modelRuntime, "completeSimple");
  const title = () => call.title({ context: "hello" });
  try {
    complete.mockResolvedValue({ ...fauxAssistantMessage("No title", { stopReason: "aborted" }), usage });
    expect(await title()).toEqual({ title: null });
    complete.mockResolvedValue({
      ...fauxAssistantMessage("", { stopReason: "error", errorMessage: "no model" }),
      usage,
    });
    await expect(title()).rejects.toThrow("no model");
    expect(await call.facts(null)).toEqual(before);

    complete.mockResolvedValue({ ...fauxAssistantMessage("A greeting"), usage });
    expect(await title()).toEqual({ title: "A greeting" });
  } finally {
    complete.mockRestore();
  }
  const after = await call.facts(null);
  expect(after.usage).toEqual({
    ...before.usage,
    cost: before.usage.cost + usage.cost.total,
    tokens: {
      ...before.usage.tokens,
      input: before.usage.tokens.input + usage.input,
      output: before.usage.tokens.output + usage.output,
      total: before.usage.tokens.total + usage.totalTokens,
    },
  });
  expect(after.messageCount).toBe(before.messageCount);
  expect(session.messages.filter(({ role }) => role !== "system")).toEqual(messages);
  sessions.delete(session);
  session.dispose();

  const reopened = await start();
  expect(reopened.ready.resumed).toBe(true);
  expect(await reopened.call.facts(null)).toEqual(after);
  expect(reopened.session.messages.filter(({ role }) => role !== "system")).toEqual(messages);
  expect(reopened.session.sessionManager.getEntries().filter(({ type }) => type === "usage")).toEqual([
    expect.objectContaining({ kind: "title", provider: "faux", model: "faux-1", usage }),
  ]);
});

// spec: DMN-1653
test("a pending title does not write into a replacement session", async () => {
  const { session, call } = await start();
  await session.prompt("hello");
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
  const complete = spyOn(session.modelRuntime, "completeSimple").mockImplementation(() => {
    started.resolve();
    return reply.promise;
  });
  try {
    const title = call.title({ context: "hello" });
    await started.promise;
    const original = session.sessionId;
    session.sessionManager.newSession();
    expect(session.sessionId).not.toBe(original);
    reply.resolve(fauxAssistantMessage("A stale title"));
    expect(await title).toEqual({ title: null });
    expect(session.sessionManager.getEntries().some(({ type }) => type === "usage")).toBe(false);
  } finally {
    complete.mockRestore();
  }
});

// spec: TST-139
test("disposing a nested Pi fixture restores the original home for resource discovery", () => {
  const inner = new PiSandbox();
  try {
    expect(process.env.HOME).toBe(inner.home);
    expect(inner.home).not.toBe(sandbox.home);
  } finally {
    inner.dispose();
  }
  expect(process.env.HOME).toBe(sandbox.home);
});

// spec: DMN-1067, TST-139
test("startup and host calls discover Pi's extension commands, prompt templates and skills", async () => {
  const { agentDir } = sandbox.init(SCRIPT);
  const write = (path: string, body: string, base = agentDir) => {
    const file = join(base, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  };
  write("extensions/extra.ts", `export default (pi) => pi.registerCommand("extra", { handler() {} });`);
  write("prompts/review.md", "---\ndescription: Review a change\n---\nReview the current change.");
  write("skills/sample/SKILL.md", "---\nname: sample\ndescription: A sample skill\n---\nSample instructions.");
  write(
    ".agents/skills/personal/SKILL.md",
    "---\nname: personal\ndescription: A local skill\n---\nTest instructions.",
    sandbox.home,
  );
  const expected: AvailableSlashCommand[] = [
    { name: "extra", source: "extension" },
    { name: "review", source: "prompt", description: "Review a change" },
    { name: "skill:sample", source: "skill", description: "A sample skill" },
    { name: "skill:personal", source: "skill", description: "A local skill" },
  ];
  const { session, call, events } = await start();
  expect(events).toContainEqual({ kind: "commands", commands: expected });
  expect(await call.commands(null)).toEqual({ commands: expected });

  write("prompts/next.md", "---\ndescription: Another prompt\n---\nNext prompt.");
  const reloadingResources = Promise.withResolvers<void>();
  const resumeReload = Promise.withResolvers<void>();
  const reload = session.resourceLoader.reload.bind(session.resourceLoader);
  const paused = spyOn(session.resourceLoader, "reload").mockImplementation(async () => {
    reloadingResources.resolve();
    await resumeReload.promise;
    await reload();
  });
  const reloaded = session.reload();
  try {
    await reloadingResources.promise;
    // Pi has invalidated the old extension API, but the new one is not ready yet.
    expect(await call.commands(null)).toEqual({ commands: expected });
  } finally {
    resumeReload.resolve();
    await reloaded;
    paused.mockRestore();
  }
  expect(await call.commands(null)).toEqual({
    commands: expect.arrayContaining([...expected, { name: "next", source: "prompt", description: "Another prompt" }]),
  });
});

// spec: DMN-2145, DMN-1068
test("stop drains a steer that finished preflight while abort was unwinding", async () => {
  const { session } = await start();
  const aborting = Promise.withResolvers<void>();
  const releaseSteer = Promise.withResolvers<void>();
  const origAbort = session.abort.bind(session);
  const abortSpy = spyOn(session, "abort").mockImplementation(async () => {
    aborting.resolve();
    await releaseSteer.promise;
    await origAbort();
  });
  try {
    // Begin an abort first; while abort() unwinds, simulate a pre-stop `say()` finishing preflight and queueing a steer.
    const stopping = stop(session);
    await aborting.promise;
    const png = {
      type: "image" as const,
      mimeType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    };
    await session.steer("late steer", [png]);
    noteQueued(session, "steering", [png]);
    releaseSteer.resolve();
    expect(await stopping).toEqual({
      soon: [{ text: "late steer", images: [png] }],
      after: [],
    });
    expect(session.pendingMessageCount).toBe(0);
    expect(session.isIdle).toBe(true);
  } finally {
    abortSpy.mockRestore();
  }
});
