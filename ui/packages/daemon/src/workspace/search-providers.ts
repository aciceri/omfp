/**
 * Declared web search providers (DMN-1460): the workspace code and declaration metadata, the ordered search, and
 * the lifetimes of its run and each provider it tries. Only checked result data and fixed failure notes leave the host.
 */

import { isObject } from "@omfp/core";
import type {
  DeclaredSearchProvider,
  SearchProviderOutcome,
  SearchProviderResult,
  SearchProviderRun,
} from "../contracts.ts";
import { RpcFailure } from "../rpc.ts";
import type { Declarations } from "./registry.ts";

export interface SearchProviderCall {
  threadId: string;
  toolCallId: string;
  /** Aborted when the search is cancelled or this provider is disposed. */
  signal: AbortSignal;
}

export interface SearchProviderDefinition {
  description?: string;
  search(query: string, call: SearchProviderCall): SearchProviderResult | Promise<SearchProviderResult>;
}

export interface SearchProvider {
  declared: DeclaredSearchProvider;
  definition: SearchProviderDefinition;
  runs: Set<AbortController>;
}

export function checkSearchProvider(name: string, definition: SearchProviderDefinition): DeclaredSearchProvider {
  if (typeof name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
    throw new TypeError("agents.searchProvider: the name must be 1–64 letters, digits, _ or -");
  }
  const label = `agents.searchProvider(${name})`;
  if (typeof definition?.search !== "function") throw new TypeError(`${label}: search is not a function`);
  if (definition.description !== undefined && typeof definition.description !== "string") {
    throw new TypeError(`${label}: description is not a string`);
  }
  return { name, ...(definition.description === undefined ? {} : { description: definition.description }) };
}

function optionalText(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function link(value: unknown): value is { title: string; url: string } & Record<string, unknown> {
  if (!isObject(value) || typeof value.title !== "string" || typeof value.url !== "string") return false;
  const url = URL.parse(value.url);
  return url?.protocol === "https:" || url?.protocol === "http:";
}

/** Project only supported fields (never return arbitrary data from plugin code). */
function checkedResult(value: unknown): SearchProviderResult | undefined {
  if (!isObject(value)) return undefined;
  const { answer, sources } = value;
  if (!optionalText(answer) || !Array.isArray(sources)) return undefined;
  const result: SearchProviderResult = { sources: [], ...(answer === undefined ? {} : { answer }) };
  for (const source of sources as unknown[]) {
    if (!link(source)) return undefined;
    const { title, url, snippet, publishedDate } = source;
    if (!optionalText(snippet) || !optionalText(publishedDate)) return undefined;
    result.sources.push({
      title,
      url,
      ...(snippet === undefined ? {} : { snippet }),
      ...(publishedDate === undefined ? {} : { publishedDate }),
    });
  }
  return result;
}

const CANCELLED = Symbol("cancelled");
const EARLY_CANCELS = 256;

function aborted(): RpcFailure {
  return new RpcFailure("aborted", "web search cancelled");
}

/** Cancelling the overall run stops fallback; disposing one provider aborts only that candidate. */
export class SearchProviderRuns {
  private readonly running = new Map<string, AbortController>();
  private readonly early = new Set<string>();

  constructor(private readonly declarations: Declarations) {}

  async run({ runId, query, threadId, toolCallId }: SearchProviderRun): Promise<SearchProviderOutcome> {
    if (this.running.has(runId)) throw new RpcFailure("conflict", "web search already running");
    if (this.early.delete(runId)) throw aborted();
    const controller = new AbortController();
    this.running.set(runId, controller);
    const notes: string[] = [];
    try {
      for (const [name, { value: provider }] of this.declarations.searchProviders.ordered()) {
        if (controller.signal.aborted) throw aborted();
        // Another candidate may have run while this declaration was removed or superseded.
        if (this.declarations.searchProviders.get(name)?.value !== provider) continue;
        const attempt = new AbortController();
        const signal = AbortSignal.any([controller.signal, attempt.signal]);
        const { promise: cancelled, resolve } = Promise.withResolvers<typeof CANCELLED>();
        const stop = () => resolve(CANCELLED);
        signal.addEventListener("abort", stop, { once: true });
        provider.runs.add(attempt);
        try {
          const value = await Promise.race([
            Promise.resolve().then(() =>
              signal.aborted ? CANCELLED : provider.definition.search(query, { threadId, toolCallId, signal }),
            ),
            cancelled,
          ]);
          if (controller.signal.aborted) throw aborted();
          if (signal.aborted || value === CANCELLED) {
            notes.push(`${name}: search cancelled`);
            continue;
          }
          const result = checkedResult(value);
          if (result !== undefined) return { provider: name, result, notes };
          notes.push(`${name}: invalid search result`);
        } catch {
          if (controller.signal.aborted) throw aborted();
          notes.push(`${name}: search failed`);
        } finally {
          signal.removeEventListener("abort", stop);
          provider.runs.delete(attempt);
        }
      }
      return { notes };
    } finally {
      this.running.delete(runId);
    }
  }

  cancel(runId: string): null {
    const controller = this.running.get(runId);
    if (controller !== undefined) controller.abort();
    else {
      this.early.add(runId);
      if (this.early.size > EARLY_CANCELS) {
        const first = this.early.values().next().value;
        if (first !== undefined) this.early.delete(first);
      }
    }
    return null;
  }
}
