// The thread host's agent telemetry in this test's process: synthetic pi session events into an `AgentTelemetry`,
// exported to an in-process OTLP collector; turns, model requests, tool calls, approvals and their content.

import { afterEach, expect, test } from "bun:test";
import type { AgentSessionEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { context, trace } from "@opentelemetry/api";
import type { ThreadInit } from "../../src/contracts.ts";
import { AgentTelemetry, withToolSpans } from "../../src/telemetry/agent.ts";
import { telemetryConfig } from "../../src/telemetry/config.ts";
import { configureTelemetry, reportToStderr, shutdownTelemetry } from "../../src/telemetry/sdk.ts";
import { type CollectedSpan, Collector, TEST_VERSIONS } from "./collector.ts";

let collector: Collector | undefined;

afterEach(async () => {
  await shutdownTelemetry();
  collector?.stop();
});

const INIT = {
  threadId: "t1",
  workspaceId: "w1",
  depth: 1,
  agent: { name: "scout", prompt: "", tools: null },
} as unknown as ThreadInit;

const MODEL = { provider: "faux", id: "faux-1" };

/** Telemetry on, with or without content, exporting to a new collector. */
async function start(includeContent: boolean): Promise<Collector> {
  collector = new Collector();
  const config = telemetryConfig({ endpoint: collector.endpoint, protocol: "http/json", includeContent });
  await configureTelemetry(config, {
    host: "thread/t1",
    versions: TEST_VERSIONS,
    bridgeConsole: false,
    report: reportToStderr,
  });
  return collector;
}

function event(value: Record<string, unknown>): AgentSessionEvent {
  return value as unknown as AgentSessionEvent;
}

function reply(text: string, fields: Record<string, unknown> = {}) {
  return {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "hm" },
      { type: "text", text },
      { type: "toolCall", id: "c1", name: "probe", arguments: { a: 1 } },
      { type: "image" },
    ],
    provider: "faux",
    model: "faux-1",
    responseId: "r1",
    usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: { total: 0.25 } },
    stopReason: "stop",
    timestamp: 2,
    ...fields,
  };
}

function named(spans: readonly CollectedSpan[], name: string): CollectedSpan[] {
  return spans.filter((span) => span.name === name);
}

// spec: DMN-1266, DMN-1267
test("a turn with model requests, tool calls and approvals, without content", async () => {
  const out = await start(false);
  const agent = new AgentTelemetry(
    INIT,
    () => MODEL,
    () => [],
  );
  const outer = trace.getTracer("test").startSpan("outer");
  const parentContext = trace.setSpan(context.active(), outer);
  const inside = context.with(parentContext, () =>
    agent.prompt("hello", () => trace.getActiveSpan()?.spanContext().spanId),
  );
  // A prompt while the turn runs joins it.
  agent.prompt("steer", () => undefined);
  agent.event(event({ type: "agent_start" }));
  agent.event(event({ type: "turn_start" }));
  agent.event(event({ type: "message_end", message: { role: "user", content: "hello" } }));
  agent.event(event({ type: "message_end", message: reply("hi") }));
  agent.event(event({ type: "turn_start" }));
  agent.event(event({ type: "tool_execution_start", toolCallId: "c1", toolName: "probe", args: { a: 1 } }));
  agent.event(
    event({ type: "tool_execution_start", toolCallId: "c1/1", toolName: "read", args: {}, parentToolCallId: "c1" }),
  );
  const inTool = agent.inTool("c1", () => trace.getActiveSpan());
  const outside = agent.inTool("unknown", () => trace.getActiveSpan());
  const allowed = await agent.approval(
    "c1",
    "probe",
    async (record) => {
      record("write", true);
      return undefined;
    },
    (result) => result === undefined,
  );
  await agent.approval(
    "nested/9",
    "bash",
    async () => ({ block: true }),
    (result) => !result.block,
  );
  await expect(
    agent.approval(
      "c1",
      "probe",
      async () => {
        throw new Error("no kernel");
      },
      () => true,
    ),
  ).rejects.toThrow("no kernel");
  agent.event(event({ type: "tool_execution_end", toolCallId: "c1/1", result: { content: [] }, isError: false }));
  agent.event(
    event({
      type: "tool_execution_end",
      toolCallId: "c1",
      result: { content: [{ type: "text", text: "bad" }] },
      isError: true,
    }),
  );
  agent.event(event({ type: "tool_execution_end", toolCallId: "gone", result: undefined, isError: false }));
  // A step that failed, then one cut short by the turn's end.
  agent.event(event({ type: "message_end", message: reply("", { stopReason: "error", errorMessage: "overloaded" }) }));
  agent.event(event({ type: "turn_start" }));
  agent.event(event({ type: "turn_start" }));
  agent.event(event({ type: "turn_end" }));
  agent.event(event({ type: "queue_update" }));
  agent.event(event({ type: "turn_start" }));
  agent.event(event({ type: "tool_execution_start", toolCallId: "c2", toolName: "hang", args: {} }));
  agent.event(event({ type: "agent_settled", aborted: true }));
  agent.event(event({ type: "agent_settled", aborted: false }));
  outer.end();
  await shutdownTelemetry();

  expect(allowed).toBeUndefined();
  const spans = out.spans;
  const [turn] = named(spans, "invoke_agent scout");
  expect(inside).toBe(turn?.spanId);
  expect(turn?.parentSpanId).toBe(outer.spanContext().spanId);
  expect(turn?.status).toBe(2);
  expect(turn?.attributes).toMatchObject({
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.agent.name": "scout",
    "gen_ai.conversation.id": "t1",
    "omfp.thread.depth": 1,
    "error.type": "aborted",
    "gen_ai.usage.input_tokens": 26,
    "gen_ai.usage.output_tokens": 10,
    "omfp.cost.usd": 0.5,
    "omfp.model.requests": 5,
  });
  const chats = named(spans, "chat faux-1");
  expect(chats.map((chat) => [chat.status, chat.attributes["error.type"] ?? null])).toEqual([
    [0, null],
    [2, "error"],
    [2, "aborted"],
    [2, "aborted"],
    [2, "aborted"],
  ]);
  expect(chats[0]?.attributes).toMatchObject({
    "gen_ai.provider.name": "faux",
    "gen_ai.request.model": "faux-1",
    "gen_ai.response.model": "faux-1",
    "gen_ai.response.id": "r1",
    "gen_ai.response.finish_reasons": ["stop"],
    "gen_ai.usage.input_tokens": 13,
    "gen_ai.usage.output_tokens": 5,
    "gen_ai.usage.cache_read.input_tokens": 2,
    "gen_ai.usage.cache_creation.input_tokens": 1,
    "omfp.cost.usd": 0.25,
  });
  const [probe] = named(spans, "execute_tool probe");
  expect(inTool?.spanContext().spanId).toBe(probe?.spanId);
  expect(outside).toBeUndefined();
  expect(probe?.status).toBe(2);
  // The failed call's output ("bad") is content: without `includeContent`, only that it failed.
  expect(probe?.statusMessage).toBe("the tool call failed");
  expect(named(spans, "execute_tool hang")[0]?.statusMessage).toBe("the turn ended");
  expect(probe?.attributes).toMatchObject({ "gen_ai.tool.call.id": "c1", "omfp.approval.decision": "allow" });
  expect(named(spans, "execute_tool read")[0]?.parentSpanId).toBe(probe?.spanId);
  expect(named(spans, "execute_tool hang")[0]?.status).toBe(2);
  const approvals = named(spans, "approval");
  expect(approvals.map((span) => [span.attributes["omfp.approval.decision"] ?? null, span.status])).toEqual([
    ["allow", 0],
    ["deny", 0],
    [null, 2],
  ]);
  expect(approvals[0]?.attributes).toMatchObject({ "omfp.approval.mode": "write", "omfp.approval.asked": true });
  expect(approvals[0]?.parentSpanId).toBe(probe?.spanId);
  expect(approvals[1]?.parentSpanId).toBe(turn?.spanId);
  const content = ["gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.tool.call.arguments"];
  expect(spans.filter((span) => content.some((key) => key in span.attributes))).toEqual([]);
});

// spec: DMN-1266, DMN-1267
test("with includeContent, prompts, replies, the history and tool calls are attributes", async () => {
  const out = await start(true);
  const history = [
    { role: "system", content: "" },
    { role: "user", content: "hello", timestamp: 1 },
    { role: "toolResult", toolCallId: "c0", content: [{ type: "text", text: "earlier" }], timestamp: 1 },
  ];
  const last = reply("hi there");
  const agent = new AgentTelemetry(
    INIT,
    () => undefined,
    () => [...history, last],
  );
  agent.prompt("hello", () => undefined);
  agent.prompt("more", () => undefined);
  agent.event(event({ type: "turn_start" }));
  agent.event(event({ type: "tool_execution_start", toolCallId: "c1", toolName: "probe", args: { a: 1 } }));
  agent.event(
    event({
      type: "tool_execution_end",
      toolCallId: "c1",
      result: { content: [{ type: "text", text: "one" }, { type: "image" }] },
      isError: true,
    }),
  );
  agent.event(event({ type: "message_end", message: last }));
  agent.promptDone(false);
  agent.promptDone(false);
  await shutdownTelemetry();

  const [turn] = named(out.spans, "invoke_agent scout");
  expect(JSON.parse(String(turn?.attributes["gen_ai.input.messages"]))).toEqual([
    { role: "user", parts: [{ type: "text", content: "hello" }] },
  ]);
  const [chat] = named(out.spans, "chat");
  expect(chat?.attributes["gen_ai.request.model"]).toBe("faux-1");
  expect(JSON.parse(String(chat?.attributes["gen_ai.input.messages"]))).toEqual([
    { role: "system", parts: [{ type: "text", content: "" }] },
    { role: "user", parts: [{ type: "text", content: "hello" }] },
    { role: "tool", parts: [{ type: "tool_call_response", id: "c0", response: "earlier" }] },
  ]);
  const output = [
    {
      role: "assistant",
      parts: [
        { type: "reasoning", content: "hm" },
        { type: "text", content: "hi there" },
        { type: "tool_call", id: "c1", name: "probe", arguments: { a: 1 } },
      ],
    },
  ];
  expect(JSON.parse(String(chat?.attributes["gen_ai.output.messages"]))).toEqual(output);
  expect(JSON.parse(String(turn?.attributes["gen_ai.output.messages"]))).toEqual(output);
  expect(named(out.spans, "execute_tool probe")[0]?.attributes).toMatchObject({
    "gen_ai.tool.call.arguments": '{"a":1}',
    "gen_ai.tool.call.result": "one\n[image]",
  });
  // With content, a failure's status keeps its output.
  expect(named(out.spans, "execute_tool probe")[0]?.statusMessage).toBe("one\n[image]");
});

// spec: DMN-1264, DMN-1266
test("a host going mid-turn ends the turn, its model request and its tool call as interrupted", async () => {
  const out = await start(false);
  const agent = new AgentTelemetry(
    INIT,
    () => MODEL,
    () => [],
  );
  agent.prompt("go", () => undefined);
  agent.event(event({ type: "turn_start" }));
  agent.event(event({ type: "message_end", message: reply("calling") }));
  agent.event(event({ type: "turn_start" }));
  agent.event(event({ type: "tool_execution_start", toolCallId: "c9", toolName: "hang", args: {} }));
  agent.interrupt();
  agent.interrupt();
  await shutdownTelemetry();
  const turn = named(out.spans, "invoke_agent scout");
  expect(turn.map((span) => [span.attributes["error.type"], span.attributes["omfp.model.requests"]])).toEqual([
    ["interrupted", 2],
  ]);
  expect(named(out.spans, "execute_tool hang").map((span) => span.status)).toEqual([2]);
  expect(named(out.spans, "chat faux-1").map((span) => span.status)).toEqual([0, 2]);
});

// spec: DMN-1266, DMN-1265
test("a refused prompt ends its turn with the error and a log record in it", async () => {
  const out = await start(false);
  const agent = new AgentTelemetry(
    INIT,
    () => MODEL,
    () => [],
  );
  agent.prompt("go", () => undefined);
  agent.promptFailed("no model", true);
  agent.promptFailed("no model", false);
  await shutdownTelemetry();
  const [turn] = named(out.spans, "invoke_agent scout");
  expect(turn?.attributes["error.type"]).toBe("prompt_failed");
  expect(out.logs.filter((log) => log.body === "prompt failed: no model").map((log) => log.traceId)).toEqual([
    turn?.traceId ?? "",
    turn?.traceId ?? "",
  ]);
});

// spec: DMN-1267
test("tools registered through withToolSpans run in their call's span", async () => {
  await start(false);
  const agent = new AgentTelemetry(
    INIT,
    () => MODEL,
    () => [],
  );
  const registered: { execute: (...args: unknown[]) => unknown }[] = [];
  const pi = {
    registerTool: (tool: { execute: (...args: unknown[]) => unknown }) => registered.push(tool),
    name: "pi",
  } as unknown as ExtensionAPI;
  const traced = withToolSpans(pi, agent);
  expect((traced as unknown as { name: string }).name).toBe("pi");
  traced.registerTool({
    name: "t",
    label: "t",
    description: "t",
    parameters: {} as never,
    execute: async (toolCallId) => ({ content: [{ type: "text", text: toolCallId }], details: trace.getActiveSpan() }),
  });
  agent.event(event({ type: "tool_execution_start", toolCallId: "c1", toolName: "t", args: {} }));
  const result = (await registered[0]?.execute("c1", {}, undefined, undefined, undefined)) as { details: unknown };
  expect(result.details).toBeDefined();
});
