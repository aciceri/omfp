/**
 * Model runtimes (D-35, DMN-940, DMN-1690, DMN-1691, DMN-1696): the kernel and thread hosts share omfp's profile
 * (`<data>/pi-agent`, `ThreadInit.agentDir`), never standalone pi's. A runtime registers the user's init declarations
 * in addition to pi's bundled catalog, without a network refresh. It reads `auth.json` again whenever the file
 * changes, so a running thread can use a login made after it started.
 */

import { join } from "node:path";
import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AvailableModel } from "@omfp/protocol";
import type { DeclaredModelProvider } from "../contracts.ts";

/** The model of a new thread when the daemon is started without `--model` and pi has none it can use (DMN-2040). */
export const DEFAULT_MODEL = { provider: "anthropic", id: "claude-opus-5-6" } as const;

// Pi's agent state requires a model. A blocked session must not leave a routable default there, even if a
// sender bypasses the RPC guards (DMN-1693, DMN-1707, DMN-1701). Accept every thinking level so Pi's bootstrap
// does not clamp the session's default or historical level before a real model is selected (DMN-1703).
export const UNAVAILABLE_MODEL: Model<Api> = {
  id: "unavailable",
  name: "Unavailable model",
  provider: "omfp:unavailable",
  api: "omfp:unavailable",
  baseUrl: "",
  input: ["text"],
  reasoning: true,
  thinkingLevelMap: { xhigh: "xhigh", max: "max" },
  contextWindow: 32_768,
  maxTokens: 4_096,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

/** Providers added to every runtime this module makes (tests register fake OAuth providers here). */
export const extraProviders = new Set<Provider>();

/** The credentials file of `agentDir`. */
export function authFile(agentDir: string): string {
  return join(agentDir, "auth.json");
}

/** A runtime with the daemon's credentials and only the model providers it was explicitly given. */
export async function createModelRuntime(
  agentDir: string,
  declarations: readonly DeclaredModelProvider[] = [],
): Promise<ModelRuntime> {
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const runtime = await ModelRuntime.create({ authPath: authFile(agentDir), modelsPath: null, refreshOnCreate: false });
  for (const provider of extraProviders) runtime.registerNativeProvider(provider);
  const existing = new Set(runtime.getProviders().map(({ id }) => id));
  for (const declaration of declarations) {
    // Never redirect a bundled provider, even if an SDK update introduces a new provider ID.
    if (existing.has(declaration.id)) continue;
    runtime.registerProvider(declaration.id, {
      api: "openai-completions",
      baseUrl: declaration.baseUrl,
      apiKey: declaration.apiKeyEnv === undefined ? "omfp-local-placeholder" : `$${declaration.apiKeyEnv}`,
      models: declaration.models.map(({ id, name, contextWindow, maxTokens, reasoning, ...thinking }) => ({
        id,
        name: name ?? id,
        input: ["text"],
        reasoning: reasoning ?? false,
        contextWindow: contextWindow ?? 32_768,
        maxTokens: maxTokens ?? 4_096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        // thinkingLevelMap, compat and sampling parameters, already validated (DMN-1696).
        ...thinking,
      })),
    });
    existing.add(declaration.id);
  }
  return runtime;
}

/** How long a new session waits to learn which providers have a credential. */
const CONFIGURED_LOOKUP_MS = 3_000;

/**
 * What a thread without a choice starts with (DMN-2040): the default model saved in pi's own settings
 * (`<agentDir>/settings.json`: `defaultProvider`, `defaultModel`) when it is usable, `"automatic"` when pi can pick one
 * of its configured providers, `undefined` when pi has no usable model or its providers do not answer in time.
 */
export async function configuredDefault(
  runtime: ModelRuntime,
  agentDir: string,
): Promise<Model<Api> | "automatic" | undefined> {
  const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const saved = SettingsManager.create(agentDir, agentDir);
  const provider = saved.getDefaultProvider();
  const id = saved.getDefaultModel();
  const expired = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => expired.resolve(undefined), CONFIGURED_LOOKUP_MS);
  const inTime = <T>(work: Promise<T>) => Promise.race([work.catch(() => undefined), expired.promise]);
  try {
    if (provider !== undefined && id !== undefined) {
      // Only its own provider is asked: another one failing must not hide the user's default.
      const model = (await inTime(runtime.getAvailable(provider)))?.find((candidate) => candidate.id === id);
      if (model !== undefined) return model;
    }
    if (!(await inTime(usableModels(runtime)))?.length) return undefined;
    // pi picks from a snapshot that is empty until a check of every provider has run. Registering a provider starts
    // one of its own, which can overtake and void this one: check again until pi sees what is usable.
    while (runtime.getAvailableSnapshot().length === 0) {
      if ((await inTime(runtime.refresh({ allowNetwork: false }))) === undefined) return undefined;
    }
    return "automatic";
  } finally {
    clearTimeout(timer);
  }
}

/** The stable identity and name of a model. */
export function modelInfo(model: Model<Api>): AvailableModel {
  return { id: model.id, name: model.name, provider: model.provider };
}

/**
 * The models `runtime` can use now: of a provider with a credential, or keyless. Check each provider independently
 * so one failing authentication check does not hide available models from other providers.
 */
export async function usableModels(runtime: ModelRuntime): Promise<AvailableModel[]> {
  // Loaded with a runtime only: a daemon without Pi has neither package.
  const { getSupportedThinkingLevels } = await import("@earendil-works/pi-ai/compat");
  const providers = runtime.getProviders();
  const available = await Promise.all(providers.map((provider) => runtime.getAvailable(provider.id).catch(() => [])));
  return available.flat().map((model) => {
    const levels = getSupportedThinkingLevels(model);
    return {
      ...modelInfo(model),
      ...(model.label === undefined ? {} : { label: model.label }),
      ...(model.rank === undefined ? {} : { rank: model.rank }),
      // A model that cannot reason has the one level `off`: there is nothing to choose.
      ...(levels.length > 1 && { thinkingLevels: levels }),
    };
  });
}
