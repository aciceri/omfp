/**
 * Declared web search providers (DMN-1460), kernel side: only the calling thread may run the chain of providers in
 * its workspace and only if its tool list includes `web_search`. The workspace host runs the plugin code;
 * stopping the thread's host cancels every search it started.
 */

import { type SearchProviderOutcome, type SearchProviderRun, WorkspaceMethods } from "../contracts.ts";
import type { CallContext, KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";
import { RpcFailure } from "../rpc.ts";

export const DeclaredSearchMethods = {
  run: "search_providers.run",
  cancel: "search_providers.cancel",
} as const;

const DEADLINE_MS = 5 * 60_000;

interface RunningSearch {
  thread: ThreadRuntime;
  cancel(): void;
}

export function install(k: KernelContext): void {
  const running = new Map<string, RunningSearch>();
  let next = 0;

  const callerThread = (call: CallContext): ThreadRuntime => {
    if (call.principal.kind !== "agent") throw new RpcFailure("unauthorized", "web search requires a thread");
    const thread = k.threads.require(call.principal.threadId);
    if (thread.row.tools !== null && !thread.row.tools.includes("web_search")) {
      throw new RpcFailure("unauthorized", "web_search is not in this thread's tool list");
    }
    return thread;
  };

  k.methods.define(DeclaredSearchMethods.run, async (raw, call): Promise<SearchProviderOutcome> => {
    const thread = callerThread(call);
    const params = new Params(DeclaredSearchMethods.run, raw);
    const { workspace } = thread;
    const run: SearchProviderRun = {
      runId: `search-${++next}`,
      threadId: thread.id,
      toolCallId: params.string("toolCallId"),
      query: params.string("query"),
    };
    const key = `${thread.id}/${run.toolCallId}`;
    if (running.has(key)) throw new RpcFailure("conflict", "web search already running");

    let sent = false;
    let cancelled = false;
    const cancelSent = () => {
      if (!sent) return;
      sent = false;
      if (workspace.host.state !== "running") return;
      void workspace.callHost(WorkspaceMethods.searchCancel, { runId: run.runId }).catch(() => {
        k.log("cannot cancel a declared web search: workspace host unavailable");
      });
    };
    const { promise: aborted, reject } = Promise.withResolvers<never>();
    running.set(key, {
      thread,
      cancel() {
        if (cancelled) return;
        cancelled = true;
        reject(new RpcFailure("aborted", "web search cancelled"));
        cancelSent();
      },
    });

    const search = async (): Promise<SearchProviderOutcome> => {
      await workspace.started();
      if (cancelled || workspace.registry.searchProviders.length === 0) return { notes: [] };
      sent = true;
      return (await workspace.callHost(WorkspaceMethods.searchRun, run, DEADLINE_MS)) as SearchProviderOutcome;
    };
    try {
      return await Promise.race([search(), aborted]);
    } catch (error) {
      cancelSent();
      throw error;
    } finally {
      running.delete(key);
    }
  });

  k.methods.define(DeclaredSearchMethods.cancel, (raw, call): null => {
    const thread = callerThread(call);
    const { cancel } = DeclaredSearchMethods;
    const toolCallId = new Params(cancel, raw).string("toolCallId");
    running.get(`${thread.id}/${toolCallId}`)?.cancel();
    return null;
  });

  k.threads.onEvent((thread, event) => {
    if (event.kind !== "process" || (event.state.state !== "stopped" && event.state.state !== "failed")) return;
    for (const search of running.values()) {
      if (search.thread === thread) search.cancel();
    }
  });
}
