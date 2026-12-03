/**
 * Contract test of the pinned pi SDK (L3): a real pi session talks over HTTP to the fake LLM through pi's own
 * `openai-completions` provider, and the test pins the events one prompt with a tool call produces, so a pi upgrade
 * that changes their order or shape fails here first (the role omp's contract tests had for omp's frames).
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentSessionEvent,
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { FakeLlm } from "../fake-llm/server.ts";

/** The pi variables read process-wide where `agentDir` is not passed, set for the test and restored after it. */
const PI_ENV = ["PI_CODING_AGENT_DIR", "PI_OFFLINE"] as const;

let root: string;
let saved: (string | undefined)[];
let llm: FakeLlm | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omfp-contract-"));
  saved = PI_ENV.map((name) => process.env[name]);
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_OFFLINE = "1";
});

afterEach(async () => {
  await llm?.stop();
  llm = undefined;
  for (const [index, name] of PI_ENV.entries()) {
    const value = saved[index];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

/** A pi session in `root` whose only model is the fake LLM's, served as the `fake` provider. */
async function fakeSession(server: FakeLlm) {
  const agentDir = join(root, "agent");
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerProvider("fake", {
    baseUrl: server.baseUrl,
    api: "openai-completions",
    apiKey: "fake-key",
    models: [
      {
        id: server.model,
        name: "Scripted",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 8192,
      },
    ],
  });
  const model = modelRuntime.getModel("fake", server.model);
  if (model === undefined) throw new Error("the fake model is not registered");
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd: root,
    agentDir,
    settingsManager,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: root,
    agentDir,
    modelRuntime,
    model,
    thinkingLevel: "off",
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(root),
    tools: ["read"],
  });
  const events: AgentSessionEvent[] = [];
  const settled = Promise.withResolvers<void>();
  session.subscribe((event) => {
    // pi keeps updating the message objects it emitted: copy each event as a worker's postMessage would.
    events.push(structuredClone(event));
    if (event.type === "agent_settled") settled.resolve();
  });
  return { session, events, settled: settled.promise };
}

/** An event's type, with the delta kind of a `message_update` and the role of a message event. */
function label(event: AgentSessionEvent): string {
  if (event.type === "message_update") return `message_update ${event.assistantMessageEvent.type}`;
  if (event.type === "message_start" || event.type === "message_end") return `${event.type} ${event.message.role}`;
  return event.type;
}

/** The events of `type`, narrowed. */
function ofType<T extends AgentSessionEvent["type"]>(events: AgentSessionEvent[], type: T) {
  return events.filter((event): event is Extract<AgentSessionEvent, { type: T }> => event.type === type);
}

test("a prompt with a tool call produces pi's events in order", async () => {
  writeFileSync(join(root, "notes.txt"), "hello from the workspace\n");
  llm = FakeLlm.start({
    model: "scripted",
    steps: [
      {
        when: { lastUserContains: "Read notes.txt" },
        reply: { text: "Reading.", toolCalls: [{ id: "call_1", name: "read", arguments: { path: "notes.txt" } }] },
        gated: true,
      },
      { reply: { text: "The notes say hello." } },
    ],
  });
  const { session, events, settled } = await fakeSession(llm);

  const prompted = session.prompt("Read notes.txt please");
  await llm.waitForGate(0);
  expect(session.isStreaming).toBe(true);
  llm.releaseGate(0);
  await prompted;
  await settled;

  expect(events.map(label)).toEqual([
    "agent_start",
    "turn_start",
    "message_start system",
    "message_end system",
    "message_start user",
    "message_end user",
    "message_start assistant",
    "message_update text_start",
    "message_update text_delta",
    "message_update text_delta",
    "message_update toolcall_start",
    "message_update toolcall_delta",
    "message_update toolcall_delta",
    "message_update toolcall_delta",
    "message_update toolcall_delta",
    "message_update text_end",
    "message_update toolcall_end",
    "message_end assistant",
    "tool_execution_start",
    "tool_execution_end",
    "message_start toolResult",
    "message_end toolResult",
    "turn_end",
    "turn_start",
    "message_start assistant",
    "message_update text_start",
    ...Array<string>(5).fill("message_update text_delta"),
    "message_update text_end",
    "message_end assistant",
    "turn_end",
    "agent_end",
    "agent_settled",
  ]);

  const [firstStart] = ofType(events, "message_start").filter((event) => event.message.role === "assistant");
  expect(firstStart?.message).toMatchObject({
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "fake",
    model: "scripted",
    stopReason: "pending",
  });
  const updates = ofType(events, "message_update").map((event) => event.assistantMessageEvent);
  expect(updates.flatMap((update) => (update.type === "text_delta" ? [update.delta] : []))).toEqual([
    "Read",
    "ing.",
    "The ",
    "note",
    "s sa",
    "y he",
    "llo.",
  ]);
  const toolCall = { type: "toolCall", id: "call_1", name: "read", arguments: { path: "notes.txt" } };
  expect(updates.find((update) => update.type === "toolcall_end")).toMatchObject({ contentIndex: 1, toolCall });
  const assistantEnds = ofType(events, "message_end").filter((event) => event.message.role === "assistant");
  expect(assistantEnds.map((event) => event.message)).toMatchObject([
    {
      content: [{ type: "text", text: "Reading." }, toolCall],
      stopReason: "toolUse",
      responseId: "chatcmpl-fake-1",
      rawStopReason: "tool_calls",
    },
    {
      content: [{ type: "text", text: "The notes say hello." }],
      stopReason: "stop",
      responseId: "chatcmpl-fake-2",
    },
  ]);
  expect(ofType(events, "tool_execution_start")).toEqual([
    { type: "tool_execution_start", toolCallId: "call_1", toolName: "read", args: { path: "notes.txt" } },
  ]);
  const fileText = [{ type: "text", text: "hello from the workspace\n" }];
  expect(ofType(events, "tool_execution_end")).toMatchObject([
    { toolCallId: "call_1", toolName: "read", result: { content: fileText }, isError: false },
  ]);
  const toolResult = { role: "toolResult", toolCallId: "call_1", toolName: "read", content: fileText, isError: false };
  expect(ofType(events, "turn_end").map((event) => event.toolResults)).toMatchObject([[toolResult], []]);
  const [end] = ofType(events, "agent_end");
  expect(end?.messages.map((message) => message.role)).toEqual([
    "system",
    "user",
    "assistant",
    "toolResult",
    "assistant",
  ]);
  expect(ofType(events, "agent_settled")).toEqual([{ type: "agent_settled", aborted: false }]);

  // What pi's provider sent: the tool offered first, then the call and its result in OpenAI's shape.
  const requests = llm.requests() as { tools?: { function: { name: string } }[]; messages: unknown[] }[];
  expect(requests.map((request) => request.tools?.map((tool) => tool.function.name))).toEqual([["read"], ["read"]]);
  expect(requests[1]?.messages.slice(-2)).toEqual([
    {
      role: "assistant",
      content: "Reading.",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"notes.txt"}' } }],
    },
    { role: "tool", content: "hello from the workspace\n", tool_call_id: "call_1" },
  ]);
  expect(llm.failures()).toEqual([]);
  expect(llm.isExhaustedCleanly()).toBe(true);
});
