/**
 * Subagents (#396): the `task` and `task_wait` tools of the thread's session (`subagents/tools.ts`), the child pi
 * sessions they run inside this thread host (`subagents/runtime.ts`), the agent kinds they may run
 * (`subagents/agents.ts`), and the host's side of `thread.subagents`, `thread.subagent_steer` and
 * `thread.subagent_cancel` (`subagents/contract.ts`; the kernel reads transcripts itself, `features/subagents.ts`).
 */

import { RpcFailure } from "../../rpc.ts";
import type { ThreadFeature, ThreadHostContext } from "../feature.ts";
import {
  type HostCancelParams,
  type HostSteerParams,
  SUBAGENT_ID,
  SUBAGENTS_FEATURE,
  SubagentHostMethods,
} from "./subagents/contract.ts";
import { Subagents } from "./subagents/runtime.ts";
import { installSubagentTools } from "./subagents/tools.ts";

/** The subagents of each thread host (one per worker; keyed by its context all the same). */
const registries = new WeakMap<ThreadHostContext, Subagents>();

function registryOf(host: ThreadHostContext): Subagents {
  let registry = registries.get(host);
  if (registry === undefined) {
    registry = new Subagents(host, installSubagentTools);
    registries.set(host, registry);
  }
  return registry;
}

export const subagentsFeature: ThreadFeature = {
  name: SUBAGENTS_FEATURE,
  extension(pi, host) {
    const registry = registryOf(host);
    installSubagentTools(pi, registry, registry.root);
  },
  attach(host) {
    const registry = registryOf(host);
    host.endpoint.handle(SubagentHostMethods.list, () => registry.snapshot());
    host.endpoint.handle(SubagentHostMethods.steer, async (params) => {
      const { subagentId, text } = params as HostSteerParams;
      await registry.steer(checkedId(subagentId), text);
      return {};
    });
    host.endpoint.handle(SubagentHostMethods.cancel, async (params) => {
      await registry.cancel(checkedId((params as HostCancelParams).subagentId));
      return {};
    });
  },
};

function checkedId(id: string): string {
  if (!SUBAGENT_ID.test(id)) throw new RpcFailure("bad_request", `\`${id}\` is not a subagent id`);
  return id;
}
