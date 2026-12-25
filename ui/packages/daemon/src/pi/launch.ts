/**
 * Pi's side of cold history and startup (DMN-1727). This module runs in the daemon and loads no SDK.
 * Every new generation takes the current settings and keeps the original tool limit and child role.
 */
import { join } from "node:path";
import type { AgentsSettings } from "@omfp/protocol";
import type { Harness } from "../agent/harness.ts";
import { complete, offer } from "../agent/offer.ts";
import { serve } from "../capability.ts";
import { type AgentScope, KernelRequests, type ModelChoice, type ThreadInit } from "../contracts.ts";
import { childRole } from "../features/subagents.ts";
import { HostStandby } from "../host-standby.ts";
import type { KernelContext } from "../kernel/context.ts";
import { RpcFailure } from "../rpc.ts";
import { hostSettings } from "../workspace/settings.ts";
import { sessionHistory } from "./history.ts";

type PiOptions = Partial<Pick<ThreadInit, "localDir" | "agent" | "modelProviders" | "swarm">>;

export function piLaunch(
  config: { readonly model: ModelChoice; readonly agentDir: string },
  scope: AgentScope,
  settings: AgentsSettings | undefined,
  tools: readonly string[] | null,
  parts: PiOptions,
): ThreadInit {
  const { agent, modelProviders, localDir } = parts;
  return {
    ...scope,
    ...hostSettings(settings),
    ...(parts.swarm && { swarm: parts.swarm }),
    model: { ...config.model },
    agentDir: config.agentDir,
    localDir: localDir ?? join(scope.sessionDir, "local"),
    ...(tools === null ? {} : { tools: [...tools] }),
    ...(agent === undefined ? {} : { agent: structuredClone(agent) }),
    ...(modelProviders === undefined ? {} : { modelProviders: structuredClone(modelProviders) }),
  };
}

export function piUnavailable() {
  return new RpcFailure(
    "unsupported",
    "Pi is unavailable. No agent started. Choose a native profile or restart with Pi enabled.",
  );
}

export function piHarness(k: KernelContext, agentDir: string | undefined, deadlineMs: number): Harness<ThreadInit> {
  const entry = k.options.threadHost ?? new URL("../hosts/thread.ts", import.meta.url);
  const model = k.options.model;
  const requireRuntime = () => {
    if (agentDir === undefined) throw piUnavailable();
    return agentDir;
  };
  return Object.freeze<Harness<ThreadInit>>({
    entry,
    ...(agentDir !== undefined && { standby: new HostStandby(entry, deadlineMs) }),
    initial: agentDir === undefined ? offer([]) : complete,
    history: sessionHistory,
    tools: {
      attach(endpoint, thread) {
        const { id, workspace } = thread;
        const caller = Object.freeze({
          client: `thread/${id}`,
          connection: null,
          principal: Object.freeze({ kind: "agent", threadId: id } as const),
        });
        const guard = () => {
          if (!endpoint.connected || !thread.authorized || workspace !== thread.workspace)
            throw new RpcFailure(
              "unauthorized",
              "The calling agent lost its workspace or task. Nothing was sent. Check the thread before retrying.",
            );
        };
        serve(endpoint, KernelRequests, {
          call: ({ method, params }) => {
            guard();
            return k.methods.call(method, params, caller);
          },
          eval: (request) => {
            const permit = thread.permit;
            const current = () => {
              guard();
              if (thread.hostState !== "running" || thread.permit !== permit)
                throw new RpcFailure(
                  "conflict",
                  "This agent stopped before evaluation. No code ran. Check the active task.",
                );
            };
            current();
            return workspace.eval(request, current);
          },
        });
      },
    },
    create: requireRuntime,
    prepare() {
      const dir = requireRuntime();
      if (model === undefined)
        throw new RpcFailure("thread_failed", "no model configured: start the daemon with --model or --faux");
      return (scope, thread) =>
        piLaunch({ model, agentDir: dir }, scope, thread.workspace.settings().agents, thread.row.tools, {
          ...childRole(k, thread),
          modelProviders: k.user.registry.modelProviders ?? [],
          ...(thread.row.swarmId && { swarm: thread.permit?.pool ?? [] }),
        });
    },
  });
}
