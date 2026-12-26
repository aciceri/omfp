/**
 * One pi agent session for a thread host (#396), built from its `ThreadInit`: the model runtime reads the credentials
 * of the daemon's `agentDir` and the model declarations from the user's init (DMN-1690, no catalog refresh).
 * Settings live in memory (pi's automatic
 * compaction and retries and its queue modes as the init says, AGT-434, AGT-435, DMN-1361), and the session resumes the newest file of the thread's
 * own session directory or starts one there. An inline extension `omfp` installs the thread features (`feature.ts`,
 * `features/index.ts`): their tools, commands and hooks. A child thread `task` started (AGT-422) gets its agent kind's
 * prompt appended to pi's system prompt, and the kind's `tools` as its whole tool set when it lists them.
 *
 * A thread with a tool list (`init.tools`, AGT-500) gives it to pi as its tool allowlist (a child's kind's tools
 * narrowed to it): pi registers no other tool, its MCP tools included, so neither the model, a `codemode` script nor
 * an extension's `executeTool` reaches one. It loads no pi extension of the agent or project folders (they run code and
 * add tools); `codemode` only when listed. An empty list (AGT-501) also loads no skills and no context files, and
 * replaces pi's coding-agent prompt, which presents tools, with {@link NO_TOOLS_PROMPT}.
 */

import { existsSync } from "node:fs";
import {
  type AgentSession,
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  type ExtensionError,
  type ExtensionUIContext,
  type ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ModelChoice, ThreadReady } from "../contracts.ts";
import { oomCommandPrefix } from "../oom.ts";
import { withToolSpans } from "../telemetry/agent.ts";
import { isBuiltinModelProvider } from "../workspace/model-providers.ts";
import { loadFauxModel } from "./faux.ts";
import type { ThreadFeature, ThreadHostContext } from "./feature.ts";
import { restoreLegacyImages } from "./legacy-images.ts";
import { configuredDefault, createModelRuntime, UNAVAILABLE_MODEL } from "./models.ts";
import { toolAllowlist } from "./tool-names.ts";

/** A created session, not bound to its host UI yet (see `bindThreadSession`). */
export interface ThreadSession {
  session: AgentSession;
  ready: ThreadReady;
}

/**
 * pi's search tools (AGT-410), added to its default tools (`read`, `bash`, `edit`, `write`) of a thread's session,
 * also a child's whose agent kind lists no tools; as modifiers, they also reach a resumed session whose recorded
 * tools lack them. They run `rg` and `fd` from `PATH`: with `PI_OFFLINE` pi never downloads them.
 */
export const SEARCH_TOOLS: readonly string[] = ["+grep", "+find", "+ls"];

/**
 * pi's `codemode` tool (AGT-412): a script calling the session's other tools, each call through the session's hooks
 * (approvals included). pi registers it inactive; this modifier activates it, as `SEARCH_TOOLS` do theirs.
 */
const CODEMODE_TOOL = "+codemode";

/** The system prompt of a thread without tools (AGT-501), in place of pi's coding-agent prompt. */
export const NO_TOOLS_PROMPT =
  "You are a helpful assistant. You have no tools: you cannot read files, run commands, browse or act on anything. " +
  "Answer from the conversation alone.";

/** Creates the session of `host.init`, its inline extension installing `features` in order. */
export async function createThreadSession(
  host: ThreadHostContext,
  features: readonly ThreadFeature[],
): Promise<ThreadSession> {
  const init = host.init;
  const modelRuntime = await createModelRuntime(init.agentDir, init.modelProviders);
  const configured =
    "fallback" in init.model && init.model.fallback ? await configuredDefault(modelRuntime, init.agentDir) : undefined;
  // Without a model pi picks one of its configured providers.
  const model = configured === "automatic" ? undefined : (configured ?? (await resolveModel(modelRuntime, init.model)));
  const { maxDelayMs, ...retry } = init.retry;
  const shellCommandPrefix = oomCommandPrefix();
  const settingsManager = SettingsManager.inMemory({
    // pi applies this in both the bash tool and AgentSession.executeBash (thread.bash / !command).
    ...(shellCommandPrefix === undefined ? {} : { shellCommandPrefix }),
    compaction: init.compaction,
    retry: maxDelayMs === undefined ? retry : { ...retry, maxAgentDelayMs: maxDelayMs },
    // How queued steers and follow-ups go in (DMN-1361, AGT-506).
    steeringMode: init.queue.steering,
    followUpMode: init.queue.followUp,
  });
  const allowed = toolAllowlist(init);
  const codemode = init.codemode && (allowed === undefined || allowed.includes("codemode"));
  const bare = allowed !== undefined && allowed.length === 0;
  const resourceLoader = new DefaultResourceLoader({
    cwd: init.cwd,
    agentDir: init.agentDir,
    settingsManager,
    // A tool list leaves out the extensions of pi's folders: code of their own, tools outside the list (AGT-500).
    ...(allowed === undefined ? {} : { noExtensions: true }),
    // No tools: no skills to read nor project instructions about tools, and no prompt presenting tools (AGT-501).
    ...(bare ? { noSkills: true, noContextFiles: true, systemPromptOverride: () => NO_TOOLS_PROMPT } : {}),
    extensionFactories: [
      // Only with `agents.codemode`: unregistered, a resumed session that had it activated cannot keep it.
      ...(codemode ? [{ name: "codemode", factory: createCodemodeExtension() }] : []),
      {
        name: "omfp",
        factory: (pi) => {
          restoreLegacyImages(pi, init.agentDir);
          // The features' tools run in their call's span, so what they ask the kernel belongs to it.
          const traced = withToolSpans(pi, host.telemetry);
          for (const feature of features) feature.extension?.(traced, host);
        },
      },
    ],
    ...(init.agent === undefined || init.agent.prompt === ""
      ? {}
      : { appendSystemPromptOverride: (base: string[]) => [...base, init.agent?.prompt ?? ""] }),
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
    ...(model === undefined ? {} : { model }),
    settingsManager,
    resourceLoader,
    sessionManager,
    tools: [...(allowed ?? init.agent?.tools ?? [...SEARCH_TOOLS, ...(codemode ? [CODEMODE_TOOL] : [])])],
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
  if (model !== undefined) return model;
  // A retired bundled daemon pin must still open history and let a thread restore or choose a saved replacement.
  // Passing a non-routable model prevents pi from substituting a model inferred from history (DMN-1701).
  if (isBuiltinModelProvider(choice.provider)) return UNAVAILABLE_MODEL;
  throw new Error(`unknown model ${choice.provider}/${choice.id}`);
}
