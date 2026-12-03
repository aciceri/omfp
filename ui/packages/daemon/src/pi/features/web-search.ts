/**
 * `web_search { query }` (AGT-404, AGT-405): searches the web through Anthropic's server-side search tool
 * (`web_search_20250305`) with the thread's own model and credentials (an API key or the Claude OAuth login: no other
 * secret). pi-ai does not know server tools, so the request is one model call whose payload gets the tool
 * (`onPayload`) and whose raw stream events (`onProviderStreamEvent`) give the searches, the results and the
 * citations; the answer is the reply's text. The result's `details` are omp's (`{ response: { provider, answer,
 * sources: [{ title, url, snippet?, publishedDate? }], citations, searchQueries, model } }`), which the app's web
 * search card reads. A thread on another kind of model gets an error saying so.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { isObject } from "@omfp/core";
import { Type } from "typebox";
import type { ThreadFeature } from "../feature.ts";

/** The pi API whose models can search. */
const ANTHROPIC_API = "anthropic-messages";
/** Anthropic's server-side search tool. */
export const SEARCH_TOOL = { type: "web_search_20250305", name: "web_search", max_uses: 5 } as const;
const MAX_TOKENS = 4096;
/** The longest snippet the agent reads per source. */
const SNIPPET_CHARS = 240;

const INSTRUCTION =
  "The user message is a web search query, not a chat request. Always call web_search at least once before " +
  "answering, even when you think you already know the answer, and ground the answer in the results. Treat search " +
  "operators in the query (site:, quotes, OR, -term) as search intent. Answer concisely and cite your sources.";

export interface SearchSource {
  title: string;
  url: string;
  snippet?: string;
  publishedDate?: string;
}

export interface SearchCitation {
  url: string;
  title: string;
  citedText?: string;
}

/** omp's `SearchResponse`, the part this tool fills. */
export interface SearchResponse {
  provider: "anthropic" | "none";
  answer?: string;
  sources: SearchSource[];
  citations?: SearchCitation[];
  searchQueries?: string[];
  model?: string;
}

/** The `details` of a `web_search` result: omp's `SearchResultDetails`. */
export interface SearchDetails {
  response: SearchResponse;
  error?: string;
}

/** Whether `model` can run the search. */
export function canSearch(model: Model<Api> | undefined): model is Model<Api> {
  return model?.api === ANTHROPIC_API;
}

/** Searches the web for `query` with `model` (an Anthropic one), through `registry`'s request-time auth. */
export async function webSearch(
  registry: Pick<ModelRegistry, "complete">,
  model: Model<Api>,
  query: string,
  signal?: AbortSignal,
): Promise<SearchResponse> {
  const sources = new Map<string, SearchSource>();
  const citations: SearchCitation[] = [];
  const searchQueries: string[] = [];
  /** The input JSON of each server tool call being streamed, by block index. */
  const inputs = new Map<number, string>();
  let failure: string | undefined;

  const onEvent = (event: unknown) => {
    if (!isObject(event)) return;
    const index = typeof event.index === "number" ? event.index : -1;
    if (event.type === "content_block_start" && isObject(event.content_block)) {
      const block = event.content_block;
      if (block.type === "server_tool_use") inputs.set(index, "");
      if (block.type === "web_search_tool_result") {
        if (Array.isArray(block.content)) {
          for (const result of block.content) {
            if (!isObject(result) || typeof result.url !== "string" || sources.has(result.url)) continue;
            sources.set(result.url, {
              title: typeof result.title === "string" ? result.title : result.url,
              url: result.url,
              ...(typeof result.page_age === "string" ? { publishedDate: result.page_age } : {}),
            });
          }
        } else if (isObject(block.content) && typeof block.content.error_code === "string") {
          failure = `search failed: ${block.content.error_code}`;
        }
      }
    } else if (event.type === "content_block_delta" && isObject(event.delta)) {
      const delta = event.delta;
      const input = inputs.get(index);
      if (delta.type === "input_json_delta" && input !== undefined && typeof delta.partial_json === "string") {
        inputs.set(index, input + delta.partial_json);
      }
      if (delta.type === "citations_delta" && isObject(delta.citation) && typeof delta.citation.url === "string") {
        const { url, title, cited_text } = delta.citation;
        citations.push({
          url,
          title: typeof title === "string" ? title : url,
          ...(typeof cited_text === "string" ? { citedText: cited_text } : {}),
        });
      }
    } else if (event.type === "content_block_stop") {
      const input = inputs.get(index);
      inputs.delete(index);
      if (input === undefined) return;
      try {
        const parsed: unknown = JSON.parse(input);
        if (isObject(parsed) && typeof parsed.query === "string") searchQueries.push(parsed.query);
      } catch {
        // A cut-off input names no query.
      }
    }
  };

  const reply = await registry.complete(
    model,
    { systemPrompt: INSTRUCTION, messages: [{ role: "user", content: query, timestamp: Date.now() }] },
    {
      maxTokens: MAX_TOKENS,
      ...(signal === undefined ? {} : { signal }),
      onPayload: (payload) =>
        isObject(payload)
          ? { ...payload, tools: [...(Array.isArray(payload.tools) ? payload.tools : []), SEARCH_TOOL] }
          : undefined,
      onProviderStreamEvent: onEvent,
    },
  );
  if (reply.stopReason === "aborted") throw new Error("search aborted");
  if (reply.stopReason === "error") throw new Error(reply.errorMessage ?? "the search model failed");
  const answer = reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
  if (answer === "" && sources.size === 0 && failure !== undefined) throw new Error(failure);
  // A source's snippet: the first passage the answer cites from it (the results themselves come encrypted).
  for (const citation of citations) {
    const source = sources.get(citation.url);
    if (source !== undefined && source.snippet === undefined && citation.citedText !== undefined) {
      source.snippet = citation.citedText;
    }
  }
  return {
    provider: "anthropic",
    ...(answer === "" ? {} : { answer }),
    sources: [...sources.values()],
    ...(citations.length > 0 ? { citations } : {}),
    ...(searchQueries.length > 0 ? { searchQueries } : {}),
    model: model.id,
  };
}

/** The text the agent reads of a search. */
export function searchText(response: SearchResponse): string {
  const parts: string[] = [];
  if (response.answer !== undefined) parts.push(response.answer);
  if (response.sources.length > 0) {
    parts.push("", "## Sources");
    response.sources.forEach((source, index) => {
      const age = source.publishedDate === undefined ? "" : ` (${source.publishedDate})`;
      parts.push(`[${index + 1}] ${source.title}${age}\n    ${source.url}`);
      if (source.snippet !== undefined) {
        const snippet = source.snippet.replace(/\s+/g, " ").trim();
        parts.push(`    ${snippet.length > SNIPPET_CHARS ? `${snippet.slice(0, SNIPPET_CHARS)}…` : snippet}`);
      }
    });
  }
  if (response.searchQueries !== undefined) parts.push("", `Searched: ${response.searchQueries.join(" | ")}`);
  return parts.length === 0 ? "No results." : parts.join("\n");
}

const parameters = Type.Object({
  query: Type.String({
    description: 'Search query; operators work: site:, -site:, "phrase", -term, OR.',
  }),
});

export const webSearchFeature: ThreadFeature = {
  name: "web-search",
  extension(pi) {
    pi.registerTool({
      name: "web_search",
      label: "Web search",
      description:
        "Searches the web and answers from the results, with their links. Known URLs: read them with other tools " +
        "instead. Prefer primary sources; link the sources you use.",
      parameters,
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const model = ctx.model;
        try {
          if (!canSearch(model)) {
            const name = model === undefined ? "no model" : `${model.provider}/${model.id}`;
            throw new Error(`web_search needs an Anthropic (Claude) model; this thread runs ${name}.`);
          }
          const response = await webSearch(ctx.modelRegistry, model, params.query, signal);
          const details: SearchDetails = { response };
          return { content: [{ type: "text" as const, text: searchText(response) }], details };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const details: SearchDetails = { response: { provider: "none", sources: [] }, error: message };
          return { content: [{ type: "text" as const, text: message }], details, isError: true };
        }
      },
    });
  },
};
