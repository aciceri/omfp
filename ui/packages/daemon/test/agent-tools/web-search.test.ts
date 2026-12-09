// `web_search`: the search through Anthropic's server tool against a loopback Anthropic Messages server (the request
// it sends and the results it reads from the stream), provider selection with faux models, and the empty chain
// in a real thread host. The result still uses the shape that the app's web search card reads.

import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, type Model, ModelsError } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { isObject } from "@omfp/core";
import { toolCard } from "../../../app/src/vm/tool.ts";
import type { SearchProviderOutcome } from "../../src/contracts.ts";
import { DeclaredSearchMethods } from "../../src/features/declared-search.ts";
import {
  SEARCH_TOOL,
  searchText,
  searchWithProviders,
  voiceSearch,
  webSearch,
  webSearchFeature,
} from "../../src/pi/features/web-search.ts";
import { thread, useSandbox } from "./support.ts";

const sandbox = useSandbox();
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const URL_A = "https://bun.sh/blog/bun-v1.4";
const URL_B = "https://github.com/oven-sh/bun/releases";

/** The SSE stream of an Anthropic reply that searched once, found two pages and cites the first. */
function searchReply(model: string): string {
  const events: [string, unknown][] = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 12, output_tokens: 1 },
        },
      },
    ],
    [
      "content_block_start",
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} },
      },
    ],
    [
      "content_block_delta",
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"query":"bun' } },
    ],
    [
      "content_block_delta",
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: ' 1.4 release"}' } },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "content_block_start",
      {
        type: "content_block_start",
        index: 1,
        content_block: {
          type: "web_search_tool_result",
          tool_use_id: "srvtoolu_1",
          content: [
            { type: "web_search_result", url: URL_A, title: "Bun 1.4", encrypted_content: "x", page_age: "2 days ago" },
            { type: "web_search_result", url: URL_B, title: "Releases", encrypted_content: "y", page_age: null },
          ],
        },
      },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 1 }],
    ["content_block_start", { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } }],
    [
      "content_block_delta",
      { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Bun 1.4 is out." } },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 2,
        delta: {
          type: "citations_delta",
          citation: {
            type: "web_search_result_location",
            url: URL_A,
            title: "Bun 1.4",
            cited_text: "Bun v1.4 is here.",
            encrypted_index: "z",
          },
        },
      },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 2 }],
    [
      "message_delta",
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 30 } },
    ],
    ["message_stop", { type: "message_stop" }],
  ];
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

/** A model runtime whose `loop` provider speaks Anthropic Messages to a loopback server; `requests` gets the bodies. */
async function loopbackRuntime(
  reply: (model: string) => string | Response = searchReply,
  provider = "loop",
  modelId = provider === "anthropic" ? "claude-haiku-5-5" : "loop-claude",
  reasoning = false,
) {
  const requests: Record<string, unknown>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as Record<string, unknown>;
      requests.push(body);
      const result = reply(String(body.model));
      return typeof result === "string"
        ? new Response(result, { headers: { "content-type": "text/event-stream" } })
        : result;
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "omfp-search-"));
  cleanups.push(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });
  const runtime = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const modelDefinition = {
    id: modelId,
    name: "Loop Claude",
    reasoning,
    ...(reasoning ? { compat: { supportsMidConvoEffort: true } } : {}),
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8_192,
  };
  runtime.registerProvider(provider, {
    baseUrl: `http://127.0.0.1:${server.port}`,
    api: "anthropic-messages",
    apiKey: "test-key",
    models: [
      { ...modelDefinition, id: "faux-large", cost: { ...modelDefinition.cost, input: 3, output: 15 } },
      modelDefinition,
    ],
  });
  const model = runtime.getModel(provider, modelId);
  if (model === undefined) throw new Error("the loop model is not registered");
  return { runtime, model, requests };
}

// spec: AGT-404
test("a search asks the model with Anthropic's web search tool and reads the answer, sources and citations", async () => {
  const { runtime, model, requests } = await loopbackRuntime();
  const response = await webSearch(runtime, model, "bun 1.4");

  expect(requests).toHaveLength(1);
  expect(requests[0]?.tools).toEqual([SEARCH_TOOL]);
  expect(requests[0]?.tool_choice).toBeUndefined();
  expect(requests[0]?.messages).toMatchObject([{ role: "user", content: [{ type: "text", text: "bun 1.4" }] }]);
  expect(response).toEqual({
    provider: "loop",
    answer: "Bun 1.4 is out.",
    sources: [
      { title: "Bun 1.4", url: URL_A, publishedDate: "2 days ago", snippet: "Bun v1.4 is here." },
      { title: "Releases", url: URL_B },
    ],
    citations: [{ url: URL_A, title: "Bun 1.4", citedText: "Bun v1.4 is here." }],
    searchQueries: ["bun 1.4 release"],
    model: "loop-claude",
  });
  expect(searchText(response)).toBe(
    [
      "Bun 1.4 is out.",
      "",
      "## Sources",
      `[1] Bun 1.4 (2 days ago)\n    ${URL_A}`,
      "    Bun v1.4 is here.",
      `[2] Releases\n    ${URL_B}`,
      "",
      "Searched: bun 1.4 release",
      "",
      "Served by: loop/loop-claude.",
    ].join("\n"),
  );
  // The app's web search card lists the sources.
  const card = toolCard(
    "call_search",
    undefined,
    {
      tool_call_id: "call_search",
      tool_name: "web_search",
      args: { query: "bun 1.4" },
      status: "succeeded",
      result: { content: [{ type: "text", text: searchText(response) }], details: { response } },
    } as never,
    undefined,
    undefined,
  );
  expect(card.view).toEqual({
    kind: "web_search",
    query: "bun 1.4",
    links: [
      { title: "Bun 1.4", url: URL_A, snippet: "Bun v1.4 is here." },
      { title: "Releases", url: URL_B, snippet: "" },
    ],
  });
});

async function fauxSearch(outcome: SearchProviderOutcome) {
  // The fake worker inherits the environment; never allow an ambient Anthropic credential to reach it.
  const credentials = Object.entries(process.env).filter(([name]) => name.startsWith("ANTHROPIC_"));
  for (const [name] of credentials) delete process.env[name];
  try {
    const host = await thread(sandbox.init(), (method, params) => {
      if (method !== DeclaredSearchMethods.run) return null;
      expect(params).toEqual({ query: "bun 1.4", toolCallId: "call_search" });
      return outcome;
    });
    const state = await host.prompt("search");
    return state.tools.find((candidate) => candidate.tool_name === "web_search");
  } finally {
    for (const [name, value] of credentials) {
      if (value !== undefined) process.env[name] = value;
    }
  }
}

// spec: AGT-405
test("web_search without any usable provider explains how to enable it", async () => {
  const run = await fauxSearch({ notes: [] });
  expect(run?.status).toBe("failed");
  const details = isObject(run?.result) ? run.result.details : undefined;
  expect(details).toHaveProperty("response", { provider: "none", sources: [] });
  const message = isObject(details) ? details.error : undefined;
  expect(message).toContain("Log in to Anthropic");
  expect(message).toContain("ctx.agents.searchProvider");
}, 20_000);

// spec: AGT-524, AGT-525, DMN-1460
test("the built-in tool sends the query to the workspace and displays the declared provider's sources", async () => {
  const result = { answer: "Example answer", sources: [{ title: "Index", url: URL_A }] };
  const run = await fauxSearch({ provider: "index", result, notes: ["first-engine: search failed"] });
  expect(run?.status).toBe("succeeded");
  const details = isObject(run?.result) ? run.result.details : undefined;
  expect(details).toEqual({ response: { ...result, provider: "index" } });
  expect(JSON.stringify(run?.result)).toContain("Served by: index");
  expect(JSON.stringify(run?.result)).toContain("first-engine: search failed");
}, 20_000);

const noDeclared = async () => ({ notes: [] });

function nonHosted(model: Model<Api>): Model<Api> {
  return { ...model, api: "openai-completions", provider: "faux", id: "faux-1" };
}

// spec: AGT-524
test("the thread's hosted model wins without consulting other candidates", async () => {
  const { runtime, model, requests } = await loopbackRuntime();
  const result = await searchWithProviders(
    {
      complete: runtime.complete.bind(runtime),
      getAvailableOfType: async () => {
        throw new Error("unneeded");
      },
    },
    model,
    "query",
    async () => {
      throw new Error("unneeded");
    },
  );
  expect(result).toMatchObject({ response: { provider: "loop", model: "loop-claude" }, notes: [] });
  expect(requests.map(({ model }) => model)).toEqual(["loop-claude"]);
});

// spec: AGT-524, AGT-525
test("another model uses the configured Anthropic provider's small catalog model", async () => {
  const { runtime, model, requests } = await loopbackRuntime(searchReply, "anthropic");
  const result = await searchWithProviders(new ModelRegistry(runtime), nonHosted(model), "query", noDeclared);
  expect(result.response).toMatchObject({ provider: "anthropic", model: model.id });
  if (result.response === undefined) throw new Error(result.notes.join("; "));
  expect(searchText(result.response, result.notes)).toContain(`anthropic/${model.id}`);
  expect(searchText(result.response, result.notes)).toContain("faux/faux-1");
  expect(requests.map(({ model }) => model)).toEqual([model.id]);
});

// spec: AGT-524, AGT-525
test("a hosted reply without evidence of search falls through to a declared engine", async () => {
  const { runtime, model } = await loopbackRuntime((id) =>
    searchReply(id)
      .split("\n\n")
      .filter((event) => {
        const serialized = event.slice(event.indexOf("data: ") + 6);
        if (!serialized || !event.includes("content_block")) return true;
        return JSON.parse(serialized).index === 2;
      })
      .join("\n\n"),
  );
  const result = await searchWithProviders(
    { complete: runtime.complete.bind(runtime), getAvailableOfType: async () => [] },
    model,
    "query",
    async () => ({ provider: "index", result: { sources: [{ title: "Index", url: URL_A }] }, notes: [] }),
  );
  expect(result.response).toEqual({ provider: "index", sources: [{ title: "Index", url: URL_A }] });
  expect(result.notes.join(" ")).toContain("loop/loop-claude");
});

// spec: DMN-1624, DMN-1631
test("voice lookup uses one small configured Anthropic model, one forced search, and a short answer", async () => {
  const { runtime, requests } = await loopbackRuntime(searchReply, "anthropic");
  const signal = new AbortController().signal;
  expect(await voiceSearch("bun 1.4", signal, async () => runtime)).toBe("Bun 1.4 is out.");
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    model: "claude-haiku-5-5",
    max_tokens: 512,
    tool_choice: { type: "tool", name: "web_search" },
    system: [{ type: "text", text: expect.stringContaining("one short sentence in the language of the query") }],
    messages: [{ role: "user", content: [{ type: "text", text: "bun 1.4" }] }],
    tools: [{ ...SEARCH_TOOL, max_uses: 1 }],
  });
});

// spec: DMN-1624
test("voice disables supported adaptive thinking without changing the regular search request", async () => {
  const { runtime, model, requests } = await loopbackRuntime(searchReply, "anthropic", "claude-haiku-5-5", true);
  await expect(voiceSearch("query", new AbortController().signal, async () => runtime)).resolves.toBe(
    "Bun 1.4 is out.",
  );
  await webSearch(runtime, model, "query");
  expect(requests[0]?.thinking).toEqual({ type: "disabled" });
  expect(requests[0]?.output_config).toBeUndefined();
  expect(requests[1]?.thinking).toMatchObject({ type: "adaptive" });
});

// spec: DMN-1631
test("voice requests but does not force search on a model that rejects forced tool choice", async () => {
  const { runtime, requests } = await loopbackRuntime(searchReply, "anthropic", "claude-opus-5-5");
  await expect(voiceSearch("query", new AbortController().signal, async () => runtime)).resolves.toBe(
    "Bun 1.4 is out.",
  );
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    model: "claude-opus-5-5",
    tools: [{ ...SEARCH_TOOL, max_uses: 1 }],
    tool_choice: { type: "auto" },
  });
});

// spec: DMN-1624
test("voice lookup waits for sources and a new complete sentence, then cancels the unfinished provider", async () => {
  const { runtime, model } = await loopbackRuntime(searchReply, "anthropic");
  const external = new AbortController();
  const started = Promise.withResolvers<void>();
  const providerStopped = Promise.withResolvers<void>();
  const completion = Promise.withResolvers<never>();
  let event: NonNullable<Parameters<ModelRegistry["complete"]>[2]>["onProviderStreamEvent"];
  const pending = voiceSearch("query", external.signal, async () => ({
    getAvailableOfType: runtime.getAvailableOfType.bind(runtime),
    complete: (_model, _context, options) => {
      event = options?.onProviderStreamEvent;
      expect(options?.signal).not.toBe(external.signal);
      options?.signal?.addEventListener("abort", () => providerStopped.resolve(), { once: true });
      started.resolve();
      return completion.promise;
    },
  }));
  await Promise.race([started.promise, pending]);
  const textStart = (index: number) =>
    event?.({ type: "content_block_start", index, content_block: { type: "text", text: "" } }, model);
  const text = (index: number, text: string) =>
    event?.({ type: "content_block_delta", index, delta: { type: "text_delta", text } }, model);
  const result = (index: number, content: unknown) =>
    event?.({ type: "content_block_start", index, content_block: { type: "web_search_tool_result", content } }, model);

  await textStart(0);
  await text(0, "A guess before the search.");
  await result(1, []);
  await textStart(2);
  await text(2, "A guess after an empty search result.");
  await result(3, [{ type: "web_search_result", url: URL_A, title: "Bun 1.4" }]);
  await text(2, " More text from a block started without sources.");
  await textStart(4);
  await text(4, "Bun 1."); // The period could be part of a version number.
  await text(4, "4 is");
  // The provider can split a sentence across citations and text blocks.
  await event?.({ type: "content_block_stop", index: 4 }, model);
  await textStart(5);
  await text(5, " out.");

  await expect(pending).resolves.toBe("Bun 1.4 is out.");
  await providerStopped.promise;
  expect(external.signal.aborted).toBe(false);
  // The result arrives even while the provider is still tearing down.
  completion.reject(new Error("private abort details"));
});

// spec: DMN-1624
test("voice lookup keeps the completed answer when no short complete sentence arrives", async () => {
  const { runtime } = await loopbackRuntime(
    (model) =>
      searchReply(model)
        .replace(
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use"',
          'event: content_block_start\ndata: {"type":"content_block_start","index":3,"content_block":{"type":"text","text":"I will search."}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":3}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use"',
        )
        .replace("Bun 1.4 is out.", "The latest Bun release"),
    "anthropic",
  );
  await expect(voiceSearch("query", new AbortController().signal, async () => runtime)).resolves.toBe(
    "The latest Bun release",
  );
});

// spec: DMN-1624
test("voice lookup neither retries nor exposes an upstream failure", async () => {
  const { runtime, requests } = await loopbackRuntime(
    () => 'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"private upstream details"}}\n\n',
    "anthropic",
  );
  await expect(voiceSearch("private query", new AbortController().signal, async () => runtime)).rejects.toThrow(
    /^Voice search unavailable\.$/,
  );
  expect(requests).toHaveLength(1);
});

// spec: DMN-1624
test("voice lookup sends no completion without an available Anthropic model", async () => {
  const { runtime, requests } = await loopbackRuntime();
  const controller = new AbortController();
  await expect(
    voiceSearch("query", controller.signal, async () => ({
      complete: runtime.complete.bind(runtime),
      getAvailableOfType: async (_type, provider, options) => {
        expect(provider).toBe("anthropic");
        expect(options?.signal).toBe(controller.signal);
        return [];
      },
    })),
  ).rejects.toThrow(/^Voice search unavailable\.$/);
  expect(requests).toHaveLength(0);
});

// spec: DMN-1624
test("voice lookup passes cancellation to the model and does not surface the abort reason", async () => {
  const { runtime } = await loopbackRuntime(searchReply, "anthropic");
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const pending = voiceSearch("query", controller.signal, async () => ({
    getAvailableOfType: runtime.getAvailableOfType.bind(runtime),
    complete: (_model, _context, options) => {
      const providerSignal = options?.signal;
      expect(providerSignal).not.toBe(controller.signal);
      const completion = new Promise<never>((_resolve, reject) => {
        providerSignal?.addEventListener("abort", () => reject(providerSignal.reason), { once: true });
      });
      started.resolve();
      return completion;
    },
  }));
  await Promise.race([started.promise, pending]);
  controller.abort(new Error("private abort details"));
  await expect(pending).rejects.toMatchObject({ name: "AbortError", message: "Voice search cancelled." });
});

function captureVoiceSearchLogs(enabled: string | undefined) {
  const prior = process.env.OMFP_VOICE_ROUTER_DEBUG;
  if (enabled === undefined) delete process.env.OMFP_VOICE_ROUTER_DEBUG;
  else process.env.OMFP_VOICE_ROUTER_DEBUG = enabled;
  const log = spyOn(console, "info").mockImplementation(() => {});
  cleanups.push(() => {
    log.mockRestore();
    if (prior === undefined) delete process.env.OMFP_VOICE_ROUTER_DEBUG;
    else process.env.OMFP_VOICE_ROUTER_DEBUG = prior;
  });
  return log;
}

const privateFailure = "private query, result, token and https://private.test/";
const diagnostic = (stage: string, requestPhase: string, completion?: string, status?: number) => [
  `[voice-router] daemon-search ${JSON.stringify({ stage, requestPhase, completion, status })}`,
];

const milestone = (stage: string) => [
  expect.stringMatching(new RegExp(`^\\[voice-router\\] daemon-search \\{"stage":"${stage}","elapsedMs":\\d+\\}$`)),
];

const streamSummary = (fields: Record<string, unknown>) => [
  `[voice-router] daemon-search ${JSON.stringify({ stage: "stream-summary", ...fields })}`,
];

const withoutResults = (reply: string) =>
  reply
    .split("\n\n")
    .filter((event) => !event.includes('"index":1'))
    .join("\n\n");
const withoutCitations = (reply: string) =>
  reply
    .split("\n\n")
    .filter((event) => !event.includes('"type":"citations_delta"'))
    .join("\n\n");

// spec: DMN-1631
test.each([
  ["delta", 8, (id: string) => withoutResults(searchReply(id))],
  [
    "initial text block",
    7,
    (id: string) =>
      withoutCitations(withoutResults(searchReply(id))).replace(
        '"content_block":{"type":"text","text":""}',
        `"content_block":${JSON.stringify({
          type: "text",
          text: "",
          citations: [{ type: "web_search_result_location", url: URL_A, title: privateFailure }],
        })}`,
      ),
  ],
] as const)(
  "a typed Anthropic web citation in the %s grounds a voice answer without a raw result block",
  async (_form, rawEvents, reply) => {
    const log = captureVoiceSearchLogs("1");
    const { runtime } = await loopbackRuntime(reply, "anthropic");
    await expect(voiceSearch(privateFailure, new AbortController().signal, async () => runtime)).resolves.toBe(
      "Bun 1.4 is out.",
    );
    expect(log.mock.calls).toEqual([
      milestone("first-web-citation"),
      milestone("first-usable-sentence"),
      streamSummary({
        toolChoice: "forced",
        rawEvents,
        searchStarts: 1,
        resultBlocks: 0,
        resultErrors: 0,
        webCitations: 1,
        webSearchRequests: 0,
      }),
      diagnostic("success", "response", "not-returned"),
    ]);
  },
);

// spec: DMN-1631
test("neither tool starts, reported search usage, nor non-web citations ground an answer", async () => {
  const log = captureVoiceSearchLogs("1");
  const { runtime } = await loopbackRuntime(
    (id) =>
      withoutResults(searchReply(id))
        .replace('"type":"web_search_result_location"', '"type":"search_result_location"')
        .replace('"output_tokens":30', '"output_tokens":30,"server_tool_use":{"web_search_requests":1}'),
    "anthropic",
  );
  await expect(voiceSearch(privateFailure, new AbortController().signal, async () => runtime)).rejects.toThrow(
    /^Voice search unavailable\.$/,
  );
  expect(log.mock.calls).toEqual([
    streamSummary({
      toolChoice: "forced",
      rawEvents: 11,
      searchStarts: 1,
      resultBlocks: 0,
      resultErrors: 0,
      webCitations: 0,
      webSearchRequests: 1,
      stopReason: "end_turn",
    }),
    diagnostic("no-hosted-result", "response", "stop"),
  ]);
});

type LoadRegistry = Parameters<typeof voiceSearch>[2];

function rejectSearch(error: unknown): never {
  throw error;
}

// spec: DMN-1624
test.each<[string, string, LoadRegistry]>([
  ["catalog-unavailable", "catalog-load", async () => rejectSearch(new Error(privateFailure))],
  [
    "auth-unavailable",
    "model-selection",
    async () => ({
      getAvailableOfType: async () => rejectSearch(new ModelsError("auth", privateFailure)),
      complete: async () => rejectSearch(new Error("unexpected completion")),
    }),
  ],
  [
    "catalog-unavailable",
    "model-selection",
    async () => ({
      getAvailableOfType: async () => rejectSearch(new ModelsError("model_source", privateFailure)),
      complete: async () => rejectSearch(new Error("unexpected completion")),
    }),
  ],
  [
    "model-unavailable",
    "model-selection",
    async () => ({
      getAvailableOfType: async () => [],
      complete: async () => rejectSearch(new Error("unexpected completion")),
    }),
  ],
])("voice lookup logs only the %s stage for selection failures", async (stage, requestPhase, loadRegistry) => {
  const log = captureVoiceSearchLogs("1");
  await expect(voiceSearch(privateFailure, new AbortController().signal, loadRegistry)).rejects.toThrow(
    /^Voice search unavailable\.$/,
  );
  expect(log.mock.calls).toEqual([diagnostic(stage, requestPhase)]);
});

// spec: DMN-1631
test.each([
  ["registry-setup", "not-sent"],
  ["provider-setup", "not-sent"],
  ["transport", "forced"],
] as const)(
  "voice lookup identifies a pi completion failure in %s without exposing its contents",
  async (phase, toolChoice) => {
    const log = captureVoiceSearchLogs("1");
    const { runtime, requests } = await loopbackRuntime(searchReply, "anthropic");
    if (phase === "registry-setup") {
      const auth = spyOn(runtime, "getAuth").mockRejectedValue(new ModelsError("oauth", privateFailure));
      cleanups.push(() => auth.mockRestore());
    } else if (phase === "provider-setup") {
      // Registry resolved auth, but Anthropic will reject this credential shape before its payload hook.
      const auth = spyOn(runtime, "getAuth").mockResolvedValue({ auth: {}, source: "test" });
      cleanups.push(() => auth.mockRestore());
    } else {
      const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new TypeError(privateFailure));
      cleanups.push(() => fetch.mockRestore());
    }
    await expect(voiceSearch(privateFailure, new AbortController().signal, async () => runtime)).rejects.toThrow(
      /^Voice search unavailable\.$/,
    );
    expect(requests).toHaveLength(0);
    expect(log.mock.calls).toEqual([
      streamSummary({
        toolChoice,
        rawEvents: 0,
        searchStarts: 0,
        resultBlocks: 0,
        resultErrors: 0,
        webCitations: 0,
        webSearchRequests: 0,
      }),
      diagnostic("provider-or-transport-error", phase, "error"),
    ]);
  },
);

// spec: DMN-1624
test.each([
  ["auth-unavailable", 401],
  ["provider-or-transport-error", 429],
] as const)("voice lookup logs only %s and HTTP %d for rejected requests", async (stage, status) => {
  const log = captureVoiceSearchLogs("1");
  const { runtime, requests } = await loopbackRuntime(
    () =>
      Response.json(
        { type: "error", error: { type: "api_error", message: privateFailure } },
        { status, headers: { "x-test-private": privateFailure } },
      ),
    "anthropic",
  );
  await expect(voiceSearch(privateFailure, new AbortController().signal, async () => runtime)).rejects.toThrow(
    /^Voice search unavailable\.$/,
  );
  expect(requests).toHaveLength(1);
  expect(log.mock.calls).toEqual([
    streamSummary({
      toolChoice: "forced",
      rawEvents: 0,
      searchStarts: 0,
      resultBlocks: 0,
      resultErrors: 0,
      webCitations: 0,
      webSearchRequests: 0,
    }),
    diagnostic(stage, "response", "error", status),
  ]);
});

// spec: DMN-1624
test.each([
  ["no-hosted-result", (reply: string) => withoutCitations(withoutResults(reply))],
  [
    "hosted-tool-error",
    (reply: string) =>
      reply.replace(
        /"content":\[\{"type":"web_search_result".*?\]/,
        `"content":${JSON.stringify({ type: "web_search_tool_result_error", error_code: privateFailure })}`,
      ),
  ],
  [
    "no-sources",
    (reply: string) => withoutCitations(reply).replace(/"content":\[\{"type":"web_search_result".*?\]/, '"content":[]'),
  ],
  ["empty-answer", (reply: string) => reply.replace("Bun 1.4 is out.", "  ")],
  [
    "provider-or-transport-error",
    () =>
      `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message: privateFailure } })}\n\n`,
  ],
] as const)("voice lookup logs safe milestones and the %s outcome for a hosted stream", async (stage, reply) => {
  const log = captureVoiceSearchLogs("1");
  const { runtime } = await loopbackRuntime((model) => reply(searchReply(model)), "anthropic");
  await expect(voiceSearch(privateFailure, new AbortController().signal, async () => runtime)).rejects.toThrow(
    /^Voice search unavailable\.$/,
  );
  expect(log.mock.calls).toEqual([
    ...(stage === "no-sources" || stage === "empty-answer" ? [milestone("first-hosted-result")] : []),
    expect.arrayContaining([expect.stringContaining('"stage":"stream-summary"')]),
    diagnostic(stage, "response", stage === "provider-or-transport-error" ? "error" : "stop"),
  ]);
  expect(log.mock.calls.flat().join("\n")).not.toContain(privateFailure);
});

// spec: DMN-1624
test("voice lookup reports aborts without exposing the reason", async () => {
  const log = captureVoiceSearchLogs("1");
  const signal = AbortSignal.abort(new Error(privateFailure));
  await expect(
    voiceSearch(privateFailure, signal, async () => rejectSearch(new Error("unexpected load"))),
  ).rejects.toMatchObject({ name: "AbortError", message: "Voice search cancelled." });
  expect(log.mock.calls).toEqual([diagnostic("aborted", "catalog-load")]);
});

// spec: DMN-1624, AGT-404
test("voice lookup logs only on exact opt-in, and main agent search never logs voice diagnostics", async () => {
  const log = captureVoiceSearchLogs(undefined);
  const { runtime, model } = await loopbackRuntime(searchReply, "anthropic");
  const signal = new AbortController().signal;
  await expect(voiceSearch(privateFailure, signal, async () => runtime)).resolves.toBe("Bun 1.4 is out.");
  process.env.OMFP_VOICE_ROUTER_DEBUG = "true";
  await expect(voiceSearch(privateFailure, signal, async () => runtime)).resolves.toBe("Bun 1.4 is out.");
  process.env.OMFP_VOICE_ROUTER_DEBUG = "1";
  await webSearch(runtime, model, privateFailure);
  expect(log.mock.calls).toEqual([]);
  await expect(voiceSearch(privateFailure, signal, async () => runtime)).resolves.toBe("Bun 1.4 is out.");
  expect(log.mock.calls).toEqual([
    milestone("first-hosted-result"),
    milestone("first-usable-sentence"),
    streamSummary({
      toolChoice: "forced",
      rawEvents: 9,
      searchStarts: 1,
      resultBlocks: 1,
      resultErrors: 0,
      webCitations: 0,
      webSearchRequests: 0,
    }),
    diagnostic("success", "response", "not-returned"),
  ]);
});

// spec: AGT-525
test("the registered description is model-independent", async () => {
  const { model } = await loopbackRuntime();
  const threadModel = nonHosted(model);
  const describe = (threadModel: Model<Api>) => {
    let description: string | undefined;
    webSearchFeature.extension?.(
      {
        registerTool: (tool: { description: string }) => {
          description = tool.description;
        },
      } as never,
      { session: () => ({ model: threadModel }) } as never,
    );
    return description;
  };
  expect(describe(model)).toBeString();
  expect(describe(model)).toBe(describe(threadModel));
  expect(describe(model)).not.toMatch(/Anthropic|model/i);
});
