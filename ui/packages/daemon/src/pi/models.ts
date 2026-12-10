/**
 * The model runtime of the daemon (#396, D-35): pi's `ModelRuntime` over omfp's own credentials,
 * `<data>/pi-agent/auth.json` (pi's `AuthStorage` format, `ThreadInit.agentDir`), never `~/.pi/agent`, with pi's
 * bundled catalog only (no `models.json`, no catalog refresh). Thread hosts and the kernel's `auth.*` both build theirs
 * here. A runtime reads `auth.json` again whenever the file changed, and a prompt checks the credential itself
 * (`checkAuth`), so a running thread uses a login made after it started without a restart.
 */

import { join } from "node:path";
import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AvailableModel } from "@omfp/protocol";

/** The model of a new thread when the daemon is started without `--model` (D-35). */
export const DEFAULT_MODEL = { provider: "anthropic", id: "claude-opus-5-5" } as const;

/** Providers added to every runtime this module makes (tests register fake OAuth providers here). */
export const extraProviders = new Set<Provider>();

/** The credentials file of `agentDir`. */
export function authFile(agentDir: string): string {
  return join(agentDir, "auth.json");
}

// Pi 1.9 registers this provider with an OAuth client approved only for Pi. The SDK cannot opt out of an
// individual builtin; a native replacement keeps its login and catalog unavailable in both kernel and thread.
const disabledGoogleAiUltra: Provider = {
  id: "google-ai-ultra",
  name: "Google AI Ultra plan",
  auth: { apiKey: { name: "Google AI Ultra plan", resolve: async () => undefined } },
  getModels: () => [],
  stream: rejectGoogleAiUltra,
  streamSimple: rejectGoogleAiUltra,
};

function rejectGoogleAiUltra(): never {
  throw new Error("Google AI Ultra requires an OAuth client approved for omfp");
}

/** A runtime reading the credentials of `agentDir`. */
export async function createModelRuntime(agentDir: string): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create({ authPath: authFile(agentDir), modelsPath: null, refreshOnCreate: false });
  runtime.registerNativeProvider(disabledGoogleAiUltra);
  for (const provider of extraProviders) runtime.registerNativeProvider(provider);
  return runtime;
}

/** A model as `auth.models` and `thread.models` list it. */
export function modelInfo(model: Model<Api>): AvailableModel {
  return { id: model.id, name: model.name, provider: model.provider };
}

/**
 * The models `runtime` can use now: of a provider with a credential, or keyless. Check each provider independently
 * so one failing authentication check does not hide available models from other providers.
 */
export async function usableModels(runtime: ModelRuntime): Promise<AvailableModel[]> {
  const providers = runtime.getProviders();
  const available = await Promise.all(providers.map((provider) => runtime.getAvailable(provider.id).catch(() => [])));
  return available.flat().map(modelInfo);
}
