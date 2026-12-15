/**
 * Scripted models for tests (#396): a `FauxScript` module's default export lists the responses of pi-ai's faux
 * provider, so a test scripts the model of a thread host from a file the host loads inside its worker
 * (`ModelChoice` `{ faux: <module path> }`). The faux provider needs no credentials and opens no connection.
 */

import { type FauxModelDefinition, type FauxResponseStep, fauxProvider, type Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

/** The default export of a faux script module. */
export interface FauxScript {
  /** The responses, in order: a message, or a factory that answers from the transcript it is given. */
  responses: FauxResponseStep[];
  /** The model the provider offers; `faux-1` when left out. The map can opt it into extended thinking levels. */
  model?: FauxModelDefinition & Pick<Model<string>, "thinkingLevelMap">;
}

/** Id of the faux provider in pi's catalog, as persisted in session files. */
export const FAUX_PROVIDER = "faux";

/** Imports the script at `path`, registers its faux provider on `runtime` and returns its model. */
export async function loadFauxModel(runtime: ModelRuntime, path: string): Promise<Model<string>> {
  // The script's path comes from the thread's init data, so it can only be imported at run time.
  const module: { default?: unknown } = await import(path);
  const script = module.default;
  if (!isFauxScript(script)) throw new Error(`${path} has no FauxScript default export`);
  const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [script.model ?? { id: "faux-1", name: "Faux 1" }] });
  faux.setResponses(script.responses);
  const model = faux.getModel();
  if (script.model?.thinkingLevelMap !== undefined) model.thinkingLevelMap = script.model.thinkingLevelMap;
  runtime.registerNativeProvider(faux.provider);
  return model;
}

function isFauxScript(value: unknown): value is FauxScript {
  return typeof value === "object" && value !== null && "responses" in value && Array.isArray(value.responses);
}
