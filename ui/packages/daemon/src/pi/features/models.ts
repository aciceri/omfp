/**
 * Models of a thread (#396): the thread host's side of `thread.models`, `thread.set_model`, `thread.thinking_levels`
 * and `thread.set_thinking` (`features/auth/models.ts` in the kernel). A thread keeps the model and thinking level it
 * was last set with across restarts: the kernel stores them, and the host applies them once its session exists (`attach`),
 * before it answers its `init`, so even a session pi never wrote to (no message yet) resumes with them. A failed
 * restore leaves the thread inspectable without sending its context to a fallback model. The only automatic
 * replacement is a trusted same-family successor to a retired built-in selection (DMN-1693, DMN-1707, DMN-1701,
 * DMN-1708, DMN-1705, DMN-1706, DMN-1709).
 */

import { clampThinkingLevel } from "@earendil-works/pi-ai/compat";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { AvailableModels, ContextUsage } from "@omfp/protocol";
import { RpcFailure } from "../../rpc.ts";
import { isBuiltinModelProvider } from "../../workspace/model-providers.ts";
import { contextUsage } from "../context-usage.ts";
import type { ThreadFeature, ThreadHostContext } from "../feature.ts";
import { newestFamilySuccessor } from "../model-family.ts";
import { modelInfo, UNAVAILABLE_MODEL, usableModels } from "../models.ts";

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

/** Thread host → kernel: keep a removed built-in choice recovered from the session when no model was stored. */
export const RECOVERED_CHOICE_METHOD = "models.recovered_choice";

/** Thread host → kernel: compare and replace the saved choice during host startup; answers whether it committed. */
export const SUCCESSOR_CHOICE_METHOD = "models.successor_choice";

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

/** The choice this host could not restore. Cleared on a successful replacement. */
const blockedModels = new WeakMap<ThreadHostContext, { id: string; thinkingLevel: string | null }>();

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
    endpoint.handle(ModelHostMethods.levels, () => ({
      levels: isModelBlocked(host) ? [] : host.session().getAvailableThinkingLevels(),
    }));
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

/** Applies the thread's stored choice. Known built-ins without credentials retain their historical fallback. */
async function restore(host: ThreadHostContext): Promise<void> {
  const { threadId, model: pin } = host.init;
  const stored = (await host.callKernel(STORED_CHOICE_METHOD, { threadId })) as StoredModelChoice | null;
  const session = host.session();
  const runtime = session.modelRuntime;
  const branch = session.sessionManager.getBranch();
  const recorded = branch.findLast((entry) => entry.type === "model_change");
  // SDK bootstrap can record the placeholder and its initial level. That entry is not a user's saved choice.
  const recordedLevel =
    recorded?.provider === UNAVAILABLE_MODEL.provider
      ? undefined
      : branch.findLast((entry) => entry.type === "thinking_level_change")?.thinkingLevel;
  const savedLevel = stored?.thinkingLevel ?? null;
  if (stored?.provider != null && stored.modelId !== null) {
    const { provider, modelId } = stored;
    if (isBuiltinModelProvider(provider) && runtime.getModel(provider, modelId) === undefined) {
      await restoreRetired(host, provider, modelId, savedLevel, stored);
      return;
    }
    const same = session.model?.provider === provider && session.model.id === modelId;
    if (!same) {
      await setModel(host, provider, modelId).catch((error: unknown) => {
        if (!isBuiltinModelProvider(provider) || runtime.getModel(provider, modelId) === undefined) {
          block(host, provider, modelId, savedLevel);
        }
        console.warn(`thread ${threadId}: the stored model ${provider}/${modelId} is not usable: ${String(error)}`);
      });
    }
  } else {
    // Pi can reconstruct a physical responder rather than the explicitly selected router. Only model_change
    // records name the selected router; do not infer a choice from an assistant reply.
    if (
      recorded !== undefined &&
      isBuiltinModelProvider(recorded.provider) &&
      runtime.getModel(recorded.provider, recorded.modelId) === undefined
    ) {
      const { provider, modelId } = recorded;
      const thinkingLevel = savedLevel ?? recordedLevel ?? null;
      await restoreRetired(host, provider, modelId, thinkingLevel, stored, true);
      return;
    }
  }
  if (isModelBlocked(host)) return;
  if (!("faux" in pin) && session.model?.provider === UNAVAILABLE_MODEL.provider) {
    block(host, pin.provider, pin.id, savedLevel ?? recordedLevel ?? null);
  } else if (savedLevel !== null && isLevel(savedLevel)) {
    session.setThinkingLevel(savedLevel);
  }
}

async function restoreRetired(
  host: ThreadHostContext,
  provider: string,
  retiredId: string,
  savedLevel: string | null,
  expected: StoredModelChoice | null,
  recovered = false,
): Promise<void> {
  const { threadId } = host.init;
  const session = host.session();
  const runtime = session.modelRuntime;
  block(host, provider, retiredId, savedLevel);
  // Avoid checking credentials when the catalog has no possible successor. Then rank only authenticated chat models,
  // which may be a subset of the catalog (for example, on a subscription).
  const possible = runtime.getModels(provider).some(({ id }) => newestFamilySuccessor(retiredId, [id]) !== undefined);
  const available = possible
    ? (await availableForSuccessor(host, provider)).filter((m) => m.provider === provider)
    : [];
  const id = newestFamilySuccessor(
    retiredId,
    available.map((model) => model.id),
  );
  // Availability can finish while a provider loads cached models. Never persist a replacement if the original
  // choice returned to the catalog during the lookup.
  const successor =
    runtime.getModel(provider, retiredId) === undefined ? available.find((model) => model.id === id) : undefined;
  if (successor === undefined) {
    // Keep the reconstructed selection, including across a branch change or a catalog restoration.
    if (recovered)
      await host.callKernel(RECOVERED_CHOICE_METHOD, {
        threadId,
        provider,
        modelId: retiredId,
        thinkingLevel: savedLevel,
      });
    return;
  }
  const preferred =
    savedLevel !== null && isLevel(savedLevel)
      ? savedLevel
      : (session.settingsManager.getModelThinkingLevel(provider, successor.id) ??
        session.settingsManager.getDefaultThinkingLevel() ??
        session.thinkingLevel);
  const thinkingLevel = clampThinkingLevel(successor, preferred);
  const committed = await host
    .callKernel(SUCCESSOR_CHOICE_METHOD, {
      threadId,
      provider,
      modelId: successor.id,
      thinkingLevel,
      expected,
    })
    .catch(() => false);
  if (committed !== true) return;
  // `getAvailable(provider)` already checked auth. Pi's setModel combines another async auth check with the
  // transcript write. Apply the staged change synchronously after commit instead, before binding hooks or
  // accepting model-backed work. Never touch the transcript on a failed compare-and-replace.
  session.agent.state.model = successor;
  session.sessionManager.appendModelChange(provider, successor.id);
  session.setThinkingLevel(thinkingLevel);
  blockedModels.delete(host);
}

const SUCCESSOR_LOOKUP_MAX_MS = 3_000;

/** Credential refresh for an optional migration must leave time for the rest of init (DMN-1709). */
async function availableForSuccessor(host: ThreadHostContext, provider: string) {
  const { initDeadlineAt } = host.init;
  const budget =
    initDeadlineAt === undefined
      ? SUCCESSOR_LOOKUP_MAX_MS
      : Math.min(SUCCESSOR_LOOKUP_MAX_MS, Math.floor((initDeadlineAt - Date.now()) / 2));
  if (budget <= 0) return [];
  const controller = new AbortController();
  const expired = Promise.withResolvers<[]>();
  const timer = setTimeout(() => {
    expired.resolve([]);
    controller.abort();
  }, budget);
  try {
    // Even a runtime that ignores cancellation cannot keep history from opening.
    const available = host.session().modelRuntime.getAvailable(provider, { signal: controller.signal });
    return await Promise.race([available, expired.promise]);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function block(host: ThreadHostContext, provider: string, modelId: string, thinkingLevel: string | null): void {
  blockedModels.set(host, { id: `${provider}/${modelId}`, thinkingLevel });
  host.session().agent.state.model = UNAVAILABLE_MODEL;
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
