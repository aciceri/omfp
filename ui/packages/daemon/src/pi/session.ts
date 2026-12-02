/**
 * One pi agent session for a thread host (#396), built from its `ThreadInit`: the model runtime reads the credentials
 * of the daemon's `agentDir` only (no `models.json`, no catalog refresh), settings live in memory (compaction and
 * retry off for now), and the session resumes the newest file of the thread's own session directory or starts one
 * there. An inline extension `omfp` gives the agent the `omfp_eval` tool, which runs code in the workspace's live host
 * through the kernel.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionError,
  type ExtensionUIContext,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { EvalParams, EvalResult, ModelChoice, ThreadInit, ThreadReady } from "../contracts.ts";
import { loadFauxModel } from "./faux.ts";

/** Name of the tool that runs code in the workspace host. */
export const EVAL_TOOL = "omfp_eval";

/** What a thread session needs from its host. */
export interface ThreadSessionHost {
  /** Runs an `omfp_eval` call in the thread's workspace host; rejects with the reason it failed. */
  evaluate(params: EvalParams): Promise<EvalResult>;
}

/** A created session, not bound to its host UI yet (see `bindThreadSession`). */
export interface ThreadSession {
  session: AgentSession;
  ready: ThreadReady;
}

/** Creates the session of `init`. */
export async function createThreadSession(init: ThreadInit, host: ThreadSessionHost): Promise<ThreadSession> {
  const modelRuntime = await ModelRuntime.create({
    authPath: join(init.agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const model = await resolveModel(modelRuntime, init.model);
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd: init.cwd,
    agentDir: init.agentDir,
    settingsManager,
    extensionFactories: [{ name: "omfp", factory: (pi) => registerOmfpTools(pi, host) }],
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.continueRecent(init.cwd, init.sessionDir);
  const sessionFile = sessionManager.getSessionFile();
  if (sessionFile === undefined) throw new Error(`no session file in ${init.sessionDir}`);
  // pi writes a new session's file with its first message, so an existing file is a resumed session.
  const resumed = existsSync(sessionFile);
  const { session } = await createAgentSession({
    cwd: init.cwd,
    agentDir: init.agentDir,
    modelRuntime,
    model,
    settingsManager,
    resourceLoader,
    sessionManager,
  });
  return { session, ready: { sessionId: session.sessionId, sessionFile, resumed } };
}

/**
 * Binds the session's extensions to the host, which emits `session_start` to them. Dialogs are not wired to the
 * windows yet: they answer what pi's own no-op context answers (cancelled), presentation calls do nothing.
 */
export async function bindThreadSession(
  session: AgentSession,
  onError: (error: ExtensionError) => void,
): Promise<void> {
  // Before binding, the runner holds pi's no-op context; a copy of it, theme included, is the host's context.
  const uiContext: ExtensionUIContext = { ...session.extensionRunner.getUIContext() };
  await session.bindExtensions({ uiContext, mode: "rpc", onError });
}

async function resolveModel(runtime: ModelRuntime, choice: ModelChoice) {
  if ("faux" in choice) return loadFauxModel(runtime, choice.faux);
  const model = runtime.getModel(choice.provider, choice.id);
  if (model === undefined) throw new Error(`unknown model ${choice.provider}/${choice.id}`);
  return model;
}

const evalParameters = Type.Object({
  code: Type.String({ description: "TypeScript: the body of a cordis plugin, with `ctx` in scope." }),
  name: Type.Optional(
    Type.String({ description: "Names the eval: a later eval with the same name replaces it and undoes its effects." }),
  ),
});

function registerOmfpTools(pi: ExtensionAPI, host: ThreadSessionHost): void {
  pi.registerTool({
    name: EVAL_TOOL,
    label: "omfp eval",
    description:
      "Runs TypeScript inside the workspace's live omfp host as the body of a cordis plugin, with `ctx` in scope. " +
      "A later eval with the same `name` replaces this one and undoes everything it registered. Returns the printed " +
      "value of the last expression.",
    parameters: evalParameters,
    async execute(_toolCallId, params) {
      const request: EvalParams = params.name === undefined ? { code: params.code } : params;
      try {
        const { output } = await host.evaluate(request);
        return { content: [{ type: "text", text: output }], details: {} };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: message }], details: {}, isError: true };
      }
    },
  });
}
