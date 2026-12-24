/**
 * Pi's side of cold history and startup (DMN-1727). This module runs in the daemon and loads no SDK.
 * Every new generation takes the current settings and keeps the original tool limit and child role.
 */
import { join } from "node:path";
import type { AgentsSettings } from "@omfp/protocol";
import type { Harness } from "../agent/harness.ts";
import { complete, offer } from "../agent/offer.ts";
import type { AgentScope, ModelChoice, ThreadInit } from "../contracts.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";
import { RpcFailure } from "../rpc.ts";
import { hostSettings } from "../workspace/settings.ts";
import { sessionHistory } from "./history.ts";

export type PiOptions = Partial<Pick<ThreadInit, "localDir" | "agent" | "modelProviders" | "swarm">>;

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

export function piHarness(
  host: Pick<Harness, "entry" | "standby">,
  dataDir: string,
  model: ModelChoice | undefined,
  options: (thread: ThreadRuntime) => PiOptions,
  enabled: boolean,
): Harness {
  return Object.freeze({
    ...host,
    initial: enabled ? complete : offer([]),
    history: sessionHistory,
    prepare() {
      if (!enabled) throw piUnavailable();
      if (model === undefined)
        throw new RpcFailure("thread_failed", "no model configured: start the daemon with --model or --faux");
      const config = { model, agentDir: join(dataDir, "pi-agent") };
      return (scope: AgentScope, thread: ThreadRuntime) =>
        piLaunch(config, scope, thread.workspace.settings().agents, thread.row.tools, options(thread));
    },
  });
}
