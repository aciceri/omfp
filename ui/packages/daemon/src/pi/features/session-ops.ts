/**
 * Session operations of a thread host (#396): the host's side of `thread.abort` (aborting gives the queued messages
 * back), `thread.queue.remove` / `thread.queue.promote`, `thread.compact`, `thread.tree`, `thread.navigate`, `thread.label`, `thread.commands`, `thread.bash` (the
 * composer's `!command`), `thread.session` (the session's facts and usage) and thread titles (one cheap model call,
 * DMN-073), answered with pi's `AgentSession` and `SessionManager` (`features/threads.ts`, `features/titles.ts` in the
 * kernel). At start the host sends the thread's slash commands as a `commands` event.
 *
 * Titles use the thread's credentials: a small model of the session's provider when one is in pi's catalog (`haiku`,
 * `mini`, `flash`, … in its id), else the session's own model; no title without credentials. A faux model (tests)
 * titles only when its script lists `titles` responses, answered by a faux provider of their own, so a title never
 * takes a response meant for the thread.
 */

import { type FauxResponseStep, fauxProvider } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { AvailableSlashCommand } from "@omfp/core";
import { RpcFailure } from "../../rpc.ts";
import { historyEvent, type PiMessage } from "../adapter.ts";
import type { ThreadFeature, ThreadHostContext } from "../feature.ts";
import {
  type NavigateRequest,
  type QueueEdit,
  type RestoredQueue,
  type SessionFacts,
  SessionOps,
  TITLE_INSTRUCTIONS,
} from "./session-ops/api.ts";

/** Longest a title call may take. */
const TITLE_TIMEOUT_MS = 120_000;
/** A title is a few words. */
const TITLE_MAX_TOKENS = 64;
/** Parts of a model id that mark a provider's small models, most wanted first. */
const SMALL_MODELS = ["haiku", "mini", "flash", "nano", "small", "lite"];
/** Provider id of the faux provider answering a faux script's `titles`. */
const FAUX_TITLES_PROVIDER = "faux-titles";

export const sessionOps: ThreadFeature = {
  name: "session-ops",
  attach(host) {
    const endpoint = host.endpoint;
    let titles: Promise<TitleModel | undefined> | undefined;
    endpoint.handle(SessionOps.abort, async (): Promise<RestoredQueue> => {
      const session = host.session();
      const { steering, followUp } = session.clearQueue();
      await session.abort();
      return { steering: steering.map((text) => ({ text })), followUp: followUp.map((text) => ({ text })) };
    });
    endpoint.handle(SessionOps.queueRemove, async (params) => {
      const { message, queue } = params as QueueEdit;
      await editQueue(host.session(), queue, message, () => {});
      return null;
    });
    endpoint.handle(SessionOps.queuePromote, async (params) => {
      const { message } = params as QueueEdit;
      await editQueue(host.session(), "followUp", message, (queued) => queued.steering.push(message));
      return null;
    });
    endpoint.handle(SessionOps.compact, async (params) => {
      const { instructions } = (params ?? {}) as { instructions?: string };
      return await host.session().compact(instructions);
    });
    endpoint.handle(SessionOps.tree, () => {
      const manager = host.session().sessionManager;
      return { tree: manager.getTree(), leafId: manager.getLeafId() };
    });
    endpoint.handle(SessionOps.navigate, async (params) => {
      const { entryId, summarize, instructions } = params as NavigateRequest;
      const session = host.session();
      requireEntry(session, entryId);
      const result = await session.navigateTree(entryId, {
        ...(summarize === undefined ? {} : { summarize }),
        ...(instructions === undefined ? {} : { customInstructions: instructions }),
      });
      if (!result.cancelled && result.aborted !== true) sendHistory(host);
      return {
        cancelled: result.cancelled,
        ...(result.aborted === undefined ? {} : { aborted: result.aborted }),
        ...(result.editorText === undefined ? {} : { editorText: result.editorText }),
      };
    });
    endpoint.handle(SessionOps.label, (params) => {
      const { entryId, label } = params as { entryId: string; label?: string };
      const session = host.session();
      requireEntry(session, entryId);
      const trimmed = label?.trim();
      session.sessionManager.appendLabelChange(entryId, trimmed === "" ? undefined : trimmed);
      return null;
    });
    endpoint.handle(SessionOps.commands, () => ({ commands: slashCommands(host.session()) }));
    endpoint.handle(SessionOps.bash, (params) =>
      bash(host, params as { command: string; excludeFromContext?: boolean }),
    );
    endpoint.handle(SessionOps.facts, () => facts(host.session()));
    endpoint.handle(SessionOps.title, async (params) => {
      const { context } = params as { context: string };
      titles ??= titleModel(host);
      const model = await titles;
      return { title: model === undefined ? null : await model(context) };
    });
    host.emit({ kind: "commands", commands: slashCommands(host.session()) });
  },
};

/**
 * Takes the first `message` out of `queue` and queues the messages again, `change` applied (pi's queue has no edit:
 * it is cleared and filled again in order); `not_found`, the queue unchanged, when `message` is not queued there.
 */
async function editQueue(
  session: AgentSession,
  queue: QueueEdit["queue"],
  message: string,
  change: (queued: { steering: string[]; followUp: string[] }) => void,
): Promise<void> {
  const queued = session.clearQueue();
  const at = queued[queue].indexOf(message);
  if (at >= 0) {
    queued[queue].splice(at, 1);
    change(queued);
  }
  for (const text of queued.steering) await session.steer(text);
  for (const text of queued.followUp) await session.followUp(text);
  if (at < 0) throw new RpcFailure("not_found", `\`${message}\` is not queued`);
}

/** `not_found` unless the session has entry `entryId`. */
function requireEntry(session: AgentSession, entryId: string): void {
  if (session.sessionManager.getEntry(entryId) === undefined) {
    throw new RpcFailure("not_found", `no entry \`${entryId}\` in the thread's session`);
  }
}

/** The session's transcript as a new `history` of the thread's topic: after a navigation, another branch shows. */
function sendHistory(host: ThreadHostContext): void {
  const session = host.session();
  host.emit(
    historyEvent(
      { sessionId: session.sessionId, sessionFile: session.sessionFile ?? "", resumed: true },
      session.messages,
    ),
  );
}

/** The slash commands of the session: its extensions' commands, its prompt templates and its skills (pi's RPC). */
function slashCommands(session: AgentSession): AvailableSlashCommand[] {
  const commands: AvailableSlashCommand[] = [];
  const described = (description: string | undefined) => (description === undefined ? {} : { description });
  for (const command of session.extensionRunner.getRegisteredCommands()) {
    commands.push({ name: command.invocationName, source: "extension", ...described(command.description) });
  }
  for (const template of session.promptTemplates) {
    commands.push({ name: template.name, source: "prompt", ...described(template.description) });
  }
  for (const skill of session.resourceLoader.getSkills().skills) {
    commands.push({ name: `skill:${skill.name}`, source: "skill", ...described(skill.description) });
  }
  return commands;
}

/**
 * Runs `command` as pi's user bash (`!command`; `!!command` keeps it out of the model's context): an extension may
 * run it itself (`user_bash`), else pi runs it in the session's cwd. Its `bashExecution` message is shown at once (as
 * pi's `message_end`); pi adds it to the session, after the current run when the agent works.
 */
async function bash(host: ThreadHostContext, params: { command: string; excludeFromContext?: boolean }) {
  const session = host.session();
  const excludeFromContext = params.excludeFromContext ?? false;
  const handled = await session.extensionRunner.emitUserBash({
    type: "user_bash",
    command: params.command,
    excludeFromContext,
    cwd: session.sessionManager.getCwd(),
  });
  let result: BashResult;
  if (handled?.result !== undefined) {
    result = handled.result;
    session.recordBashResult(params.command, result, { excludeFromContext });
  } else {
    result = await session.executeBash(params.command, undefined, {
      excludeFromContext,
      ...(handled?.operations === undefined ? {} : { operations: handled.operations }),
    });
  }
  const message = {
    role: "bashExecution",
    command: params.command,
    output: result.output,
    exitCode: result.exitCode,
    cancelled: result.cancelled,
    truncated: result.truncated,
    ...(result.fullOutputPath === undefined ? {} : { fullOutputPath: result.fullOutputPath }),
    timestamp: Date.now(),
    excludeFromContext,
  };
  host.emit({ kind: "pi", event: { type: "message_end", message } as never });
  return result;
}

function facts(session: AgentSession): SessionFacts {
  const stats = session.getSessionStats();
  const context = session.getContextUsage();
  const model = session.model;
  return {
    sessionId: session.sessionId,
    sessionFile: session.sessionFile ?? null,
    messageCount: session.messages.filter((message: PiMessage) => message.role !== "system").length,
    model: model === undefined ? null : `${model.provider}/${model.id}`,
    thinkingLevel: session.thinkingLevel,
    usage: {
      cost: stats.cost,
      tokens: stats.tokens,
      ...(context === undefined || context.tokens === null || context.percent === null
        ? {}
        : { context: { tokens: context.tokens, contextWindow: context.contextWindow, percent: context.percent } }),
    },
  };
}

/** pi's result of a user bash. */
type BashResult = Awaited<ReturnType<AgentSession["executeBash"]>>;

/** Answers a title's context with the model's text. */
type TitleModel = (context: string) => Promise<string>;

/** The model that titles this thread; `undefined` when none may (no credentials, a faux script without titles). */
async function titleModel(host: ThreadHostContext): Promise<TitleModel | undefined> {
  const session = host.session();
  const runtime = session.modelRuntime;
  const choice = host.init.model;
  if ("faux" in choice) {
    // The script's path comes from the thread's init data: only known at run time.
    const module: { default?: { titles?: FauxResponseStep[] } } = await import(choice.faux);
    const steps = module.default?.titles;
    if (steps === undefined) return undefined;
    const faux = fauxProvider({ provider: FAUX_TITLES_PROVIDER, models: [{ id: "titles", name: "Faux titles" }] });
    faux.setResponses(steps);
    runtime.registerNativeProvider(faux.provider);
    const model = faux.getModel();
    return (context) => complete(session, model, context);
  }
  const current = session.model;
  if (current === undefined || !runtime.hasConfiguredAuth(current.provider)) return undefined;
  const model = smallModel(runtime.getModels(current.provider)) ?? current;
  return (context) => complete(session, model, context);
}

/** The provider's small model most wanted (the newest id of the first kind found), if any. */
function smallModel<M extends { id: string }>(models: readonly M[]): M | undefined {
  for (const kind of SMALL_MODELS) {
    const matching = models.filter((model) => model.id.toLowerCase().includes(kind));
    matching.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    if (matching[0] !== undefined) return matching[0];
  }
  return undefined;
}

async function complete(session: AgentSession, model: NonNullable<AgentSession["model"]>, context: string) {
  const reply = await session.modelRuntime.completeSimple(
    model,
    {
      systemPrompt: TITLE_INSTRUCTIONS,
      messages: [{ role: "user", content: context, timestamp: Date.now() }],
    },
    { maxTokens: TITLE_MAX_TOKENS, signal: AbortSignal.timeout(TITLE_TIMEOUT_MS) },
  );
  if (reply.stopReason === "error" || reply.stopReason === "aborted") {
    throw new Error(reply.errorMessage ?? "the title model failed");
  }
  return reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}
