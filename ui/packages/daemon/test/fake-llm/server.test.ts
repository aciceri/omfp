/** Behavior of the fake LLM over HTTP, as pi's `openai-completions` provider sees it. */

import { afterEach, expect, test } from "bun:test";
import { FakeLlm, type Script, splitChars } from "./server.ts";

const MODEL = "scripted";

const servers: FakeLlm[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

function start(steps: Script["steps"]): FakeLlm {
  const server = FakeLlm.start({ model: MODEL, steps });
  servers.push(server);
  return server;
}

function postChat(server: FakeLlm, userText: string, stream: boolean): Promise<Response> {
  return fetch(`${server.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      stream,
      messages: [
        { role: "system", content: "be terse" },
        { role: "user", content: userText },
      ],
    }),
  });
}

/** The `data:` payloads of an SSE body, asserting the framing on the way. */
function ssePayloads(body: string): string[] {
  expect(body.endsWith("\n\n")).toBe(true);
  return body
    .split("\n\n")
    .filter((event) => event !== "")
    .map((event) => {
      expect(event.startsWith("data: ")).toBe(true);
      return event.slice("data: ".length);
    });
}

interface Chunk {
  object: string;
  model: string;
  choices: { delta: { content?: string; tool_calls?: ToolCallDelta[] }; finish_reason: string | null }[];
  usage?: unknown;
}

interface ToolCallDelta {
  index: number;
  id?: string;
  type?: string;
  function: { name?: string; arguments?: string };
}

function jsonChunks(payloads: string[]): Chunk[] {
  return payloads.filter((payload) => payload !== "[DONE]").map((payload) => JSON.parse(payload) as Chunk);
}

const finishReasons = (chunks: Chunk[]) => chunks.flatMap((chunk) => chunk.choices[0]?.finish_reason ?? []);

// spec: TST-020
test("streams scripted text as chat completion chunks ending with [DONE]", async () => {
  const server = start([{ reply: { text: "Hello from the fake model" } }]);

  const response = await postChat(server, "say hi", true);

  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  const payloads = ssePayloads(await response.text());
  expect(payloads.at(-1)).toBe("[DONE]");
  const chunks = jsonChunks(payloads);
  expect(chunks.map((chunk) => chunk.choices[0]?.delta.content ?? "").join("")).toBe("Hello from the fake model");
  expect(chunks.length).toBeGreaterThan(3);
  expect(chunks.every((chunk) => chunk.object === "chat.completion.chunk" && chunk.model === MODEL)).toBe(true);
  expect(finishReasons(chunks)).toEqual(["stop"]);
  expect(chunks.some((chunk) => chunk.usage !== undefined)).toBe(true);
});

// spec: TST-020
test("streams tool calls with their arguments split across chunks", async () => {
  const args = { command: "echo hello world from a long command" };
  const server = start([{ reply: { toolCalls: [{ id: "call_1", name: "bash", arguments: args }] } }]);

  const chunks = jsonChunks(ssePayloads(await (await postChat(server, "run it", true)).text()));

  const deltas = chunks.flatMap((chunk) => chunk.choices[0]?.delta.tool_calls ?? []);
  expect(deltas.length).toBeGreaterThan(2);
  expect(deltas[0]).toMatchObject({ id: "call_1", type: "function", function: { name: "bash" } });
  expect(deltas.every((delta) => delta.index === 0)).toBe(true);
  expect(JSON.parse(deltas.map((delta) => delta.function.arguments ?? "").join(""))).toEqual(args);
  expect(finishReasons(chunks)).toEqual(["tool_calls"]);
});

// spec: TST-020
test("answers a request that does not stream with one complete message", async () => {
  const server = start([{ reply: { text: "short answer" } }]);

  const body = await (await postChat(server, "hi", false)).json();

  expect(body).toMatchObject({
    object: "chat.completion",
    choices: [{ message: { role: "assistant", content: "short answer" }, finish_reason: "stop" }],
  });
});

// spec: TST-020
test("records every request body in order, also at /__requests", async () => {
  const server = start([{ reply: { text: "one" } }, { reply: { text: "two" } }]);

  await (await postChat(server, "first", true)).text();
  await (await postChat(server, "second", true)).text();

  const contents = (requests: { messages: { content: string }[] }[]) =>
    requests.map((request) => request.messages[1]?.content);
  expect(contents(server.requests() as never)).toEqual(["first", "second"]);
  expect(contents(await (await fetch(server.baseUrl.replace(/\/v1$/, "/__requests"))).json())).toEqual([
    "first",
    "second",
  ]);
});

// spec: TST-020
test("replies only when the matcher accepts the last user message", async () => {
  const server = start([{ when: { lastUserContains: "weather" }, reply: { text: "sunny" } }]);

  expect((await postChat(server, "tell me a joke", true)).status).toBe(500);
  expect(server.failures()).toHaveLength(1);
  expect((await postChat(server, "what's the weather?", true)).status).toBe(200);
});

// spec: TST-020
test("an any-order step answers a matching request before the steps ahead of it", async () => {
  const server = start([
    { when: { lastUserContains: "parent" }, reply: { text: "p" } },
    { when: { lastUserContains: "child" }, reply: { text: "c" }, anyOrder: true },
    { when: { lastUserContains: "late" }, reply: { text: "l" } },
  ]);

  const child = await postChat(server, "child", false);
  expect((await child.json()).choices[0].message.content).toBe("c");
  expect((await postChat(server, "late", false)).status).toBe(500);
  expect(server.failures()).toHaveLength(1);
  expect((await postChat(server, "parent", false)).status).toBe(200);
  expect((await postChat(server, "late", false)).status).toBe(200);
});

// spec: TST-020
test("reports requests beyond the end of the script", async () => {
  const server = start([{ reply: { text: "only answer" } }]);

  await (await postChat(server, "first", true)).text();
  const extra = await postChat(server, "second", true);

  expect(extra.status).toBe(500);
  const failures = server.failures();
  expect(failures).toHaveLength(1);
  expect(failures[0]).toContain("second");
  expect(server.isExhaustedCleanly()).toBe(false);
});

// spec: TST-020
test("lists the scripted model", async () => {
  const server = start([]);

  const body = await (await fetch(`${server.baseUrl}/models`)).json();

  expect(body).toMatchObject({ object: "list", data: [{ id: MODEL }] });
});

// spec: TST-020
test("is exhausted cleanly only after every step was consumed without failures", async () => {
  const server = start([{ reply: { text: "done" } }]);
  expect(server.isExhaustedCleanly()).toBe(false);

  await (await postChat(server, "go", true)).text();

  expect(server.isExhaustedCleanly()).toBe(true);
});

// spec: TST-020
test("a gated step holds its reply until released", async () => {
  const server = start([{ reply: { text: "late answer" }, gated: true }]);
  let answered = false;
  const pending = postChat(server, "wait for it", true).then(async (response) => {
    answered = true;
    return response.text();
  });

  await server.waitForGate(0);
  expect(answered).toBe(false);
  expect(server.requests()).toHaveLength(1);

  server.releaseGate(0);
  expect(await pending).toContain("late");
  expect(server.isExhaustedCleanly()).toBe(true);
});

// spec: TST-020
test("a gated step may be released with another reply", async () => {
  const server = start([{ reply: { text: "scripted" }, gated: true }]);
  const pending = postChat(server, "wait for it", false).then((response) => response.json());

  await server.waitForGate(0);
  server.releaseGate(0, { text: "learned meanwhile" });

  expect((await pending).choices[0].message.content).toBe("learned meanwhile");
  expect(server.isExhaustedCleanly()).toBe(true);
});

// spec: TST-020
test("stopping the server releases a held step", async () => {
  const server = FakeLlm.start({ model: MODEL, steps: [{ reply: { text: "held" }, gated: true }] });
  const pending = postChat(server, "wait", true).then(
    (response) => response.text(),
    () => "closed",
  );
  await server.waitForGate(0);

  await server.stop();

  expect(await pending).toBeString();
});

// spec: TST-020
test("text splits into pieces of whole characters", () => {
  expect(splitChars("héllo wörld", 4)).toEqual(["héll", "o wö", "rld"]);
  expect(splitChars("", 4)).toEqual([]);
});
