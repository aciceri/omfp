// `web_search`: the search through Anthropic's server tool against a loopback Anthropic Messages server (the request
// it sends, the answer, sources and citations it reads from the stream), and the tool in a real thread host, whose
// faux model cannot search, in omp's result shape that the app's web search card reads.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { isObject } from "@omfp/core";
import { toolCard } from "../../../app/src/vm/tool.ts";
import { SEARCH_TOOL, searchText, webSearch } from "../../src/pi/features/web-search.ts";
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
async function loopbackRuntime() {
  const requests: Record<string, unknown>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as Record<string, unknown>;
      requests.push(body);
      return new Response(searchReply(String(body.model)), { headers: { "content-type": "text/event-stream" } });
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
  runtime.registerProvider("loop", {
    baseUrl: `http://127.0.0.1:${server.port}`,
    api: "anthropic-messages",
    apiKey: "test-key",
    models: [
      {
        id: "loop-claude",
        name: "Loop Claude",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 8_192,
      },
    ],
  });
  const model = runtime.getModel("loop", "loop-claude");
  if (model === undefined) throw new Error("the loop model is not registered");
  return { runtime, model, requests };
}

// spec: AGT-404
test("a search asks the model with Anthropic's web search tool and reads the answer, sources and citations", async () => {
  const { runtime, model, requests } = await loopbackRuntime();
  const response = await webSearch(runtime, model, "bun 1.4");

  expect(requests).toHaveLength(1);
  expect(requests[0]?.tools).toEqual([SEARCH_TOOL]);
  expect(requests[0]?.messages).toMatchObject([{ role: "user", content: [{ type: "text", text: "bun 1.4" }] }]);
  expect(response).toEqual({
    provider: "anthropic",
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

// spec: AGT-405
test("web_search on a thread whose model cannot search fails saying so", async () => {
  const host = await thread(sandbox.init());
  const state = await host.prompt("search");
  const run = state.tools.find((candidate) => candidate.tool_name === "web_search");
  expect(run?.status).toBe("failed");
  expect(isObject(run?.result) ? run.result.details : undefined).toEqual({
    response: { provider: "none", sources: [] },
    error: "web_search needs an Anthropic (Claude) model; this thread runs faux/faux-1.",
  });
  expect(state.transcript.at(-1)?.message).toMatchObject({
    role: "assistant",
    content: [
      { type: "text", text: "searched: web_search needs an Anthropic (Claude) model; this thread runs faux/faux-1." },
    ],
  });
}, 20_000);
