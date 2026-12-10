/**
 * Models of a thread (#396): the thread host's side of `thread.models`, `thread.set_model`, `thread.thinking_levels`
 * and `thread.set_thinking` (`features/auth/models.ts` in the kernel). A thread keeps the model and thinking level it
 * was last set with across restarts: the kernel stores them, and the host applies them once its session exists (`attach`),
 * before it answers its `init`, so even a session pi never wrote to (no message yet) resumes with them. A failed
 * restore of an operator model leaves the thread inspectable, but must never send its context to the fallback
 * model (DMN-1693).
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { AvailableModels, ContextUsage } from "@omfp/protocol";
import { RpcFailure } from "../../rpc.ts";
import { isBuiltinModelProvider } from "../../workspace/model-providers.ts";
import { contextUsage } from "../context-usage.ts";
import type { ThreadFeature, ThreadHostContext } from "../feature.ts";
import { modelInfo, usableModels } from "../models.ts";

/** Kernel → thread host calls of this feature. */
export const ModelHostMethods = {
  /** `null` → `AvailableModels`: the models the session can switch to. */
  list: "models.list",
  /** `{ provider, modelId }` → `ModelChoiceState`. */
  set: "models.set",
  /** `null` → `{ levels }`: the thinking levels of the current model. */
  levels: "models.levels",
  /** `{ level }` → `ModelChoiceState`. */
  setThinking: "models.set_thinking",
  /** `null` → model, thinking level and live context usage for `thread.state`. */
  current: "models.current",
} as const;

/** Thread host → kernel: the thread's stored choice, `StoredModelChoice | null`. */
export const STORED_CHOICE_METHOD = "models.thread_choice";

/** Kernel → thread host: an explicit model selection has been saved and may now resume deferred work. */
export const MODEL_APPLIED_NOTICE = "models.applied";

/** What the kernel keeps of a thread's choice; `null` fields were never set. */
export interface StoredModelChoice {
  provider: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
}

/** The session's model (`null` without one) and thinking level. */
export interface ModelChoiceState {
  model: { id: string; name: string; provider: string } | null;
  thinkingLevel: string;
}

/** The explicit choice this host could not restore. Only a successful explicit selection clears it. */
const blockedModels = new WeakMap<ThreadHostContext, { id: string; thinkingLevel: string | null }>();

// Pi's agent state requires a model. After a failed restore, remove the routable default from that state too:
// even a sender bypassing the RPC guards (including auto-compaction before a turn) has no provider or endpoint.
const UNAVAILABLE_MODEL: Model<Api> = {
  id: "unavailable",
  name: "Unavailable model",
  provider: "omfp:unavailable",
  api: "omfp:unavailable",
  baseUrl: "",
  input: ["text"],
  reasoning: false,
  contextWindow: 32_768,
  maxTokens: 4_096,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

export function isModelBlocked(host: ThreadHostContext): boolean {
  return blockedModels.has(host);
}

/** Guard any operation that could send the thread's context to a model. */
export function requireUsableModel(host: ThreadHostContext): void {
  const blocked = blockedModels.get(host);
  if (blocked !== undefined) {
    throw new RpcFailure("omp_error", `stored model ${blocked.id} is not usable; restore it or select another model`);
  }
}

export const models: ThreadFeature = {
  name: "models",
  async attach(host) {
    const endpoint = host.endpoint;
    endpoint.handle(ModelHostMethods.list, async (): Promise<AvailableModels> => {
      return { models: await usableModels(host.session().modelRuntime) };
    });
    endpoint.handle(ModelHostMethods.set, async (params) => {
      const { provider, modelId } = params as { provider: string; modelId: string };
      await setModel(host, provider, modelId);
      const level = blockedModels.get(host)?.thinkingLevel;
      if (typeof level === "string" && isLevel(level)) host.session().setThinkingLevel(level);
      blockedModels.delete(host);
      return current(host);
    });
    endpoint.handle(ModelHostMethods.levels, () => ({ levels: host.session().getAvailableThinkingLevels() }));
    endpoint.handle(ModelHostMethods.setThinking, (params) => {
      const { level } = params as { level: string };
      const session = host.session();
      if (!isLevel(level)) throw new RpcFailure("bad_request", `unknown thinking level ${level}`);
      requireUsableModel(host);
      session.setThinkingLevel(level);
      return current(host);
    });
    endpoint.handle(ModelHostMethods.current, (): ModelChoiceState & { contextUsage?: ContextUsage } => {
      const usage = isModelBlocked(host) ? undefined : contextUsage(host.session());
      return { ...current(host), ...(usage === undefined ? {} : { contextUsage: usage }) };
    });
    await restore(host);
  },
};

/** Applies the thread's stored choice. Built-ins retain their historical fallback; operator models fail closed. */
async function restore(host: ThreadHostContext): Promise<void> {
  const stored = (await host.callKernel(STORED_CHOICE_METHOD, {
    threadId: host.init.threadId,
  })) as StoredModelChoice | null;
  if (stored === null) return;
  const session = host.session();
  if (stored.provider !== null && stored.modelId !== null) {
    const same = session.model?.provider === stored.provider && session.model.id === stored.modelId;
    if (!same) {
      const id = `${stored.provider}/${stored.modelId}`;
      const provider = stored.provider;
      await setModel(host, provider, stored.modelId).catch((error: unknown) => {
        if (!isBuiltinModelProvider(provider)) {
          blockedModels.set(host, { id, thinkingLevel: stored.thinkingLevel });
          session.agent.state.model = UNAVAILABLE_MODEL;
        }
        console.warn(`thread ${host.init.threadId}: the stored model ${id} is not usable: ${String(error)}`);
      });
    }
  }
  if (!isModelBlocked(host) && stored.thinkingLevel !== null && isLevel(stored.thinkingLevel)) {
    session.setThinkingLevel(stored.thinkingLevel);
  }
}

async function setModel(host: ThreadHostContext, provider: string, modelId: string): Promise<void> {
  const session = host.session();
  const model = session.modelRuntime.getModel(provider, modelId);
  if (model === undefined) throw new RpcFailure("bad_request", `unknown model ${provider}/${modelId}`);
  try {
    await session.setModel(model);
  } catch (error) {
    // pi refuses a model of a provider without a credential.
    throw new RpcFailure("omp_error", error instanceof Error ? error.message : String(error));
  }
}

function current(host: ThreadHostContext): ModelChoiceState {
  const session = host.session();
  return {
    model: isModelBlocked(host) || session.model === undefined ? null : modelInfo(session.model),
    thinkingLevel: session.thinkingLevel,
  };
}

type ThinkingLevel = Parameters<AgentSession["setThinkingLevel"]>[0];

const LEVELS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] satisfies ThinkingLevel[];

/** Whether `level` is one of pi's thinking levels. */
export function isLevel(level: string): level is ThinkingLevel {
  return LEVELS.includes(level);
}
