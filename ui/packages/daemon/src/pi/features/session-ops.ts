/**
 * Session operations of a thread host (#396): the host's side of `thread.abort` (aborting gives the queued messages
 * back), `thread.queue.remove` / `thread.queue.promote` (the queued messages keep their images, DMN-1251),
 * `thread.compact`, `thread.tree`, `thread.navigate`, `thread.label`, `thread.commands`, `thread.bash` (the
 * composer's `!command`), `thread.session` (the session's facts and usage) and thread titles (one cheap model call,
 * DMN-1070), answered with pi's `AgentSession` and `SessionManager` (`features/threads.ts`, `features/titles.ts` in the
 * kernel). At start the host sends the thread's slash commands as a `commands` event.
 *
 * Titles use the thread's credentials, checked at each request (pi's `checkAuth`, not the cached availability):
 * a small model of the session's provider when one is in pi's catalog (`haiku`,
 * `mini`, `flash`, … in its id), else the session's own model; no title without credentials. A faux model (tests)
 * titles the same way only when its script says `titles: true` (its responses then answer the title requests too,
 * which carry the title instructions as their system prompt); other scripts never title, so a title never takes a
 * response meant for their thread. Successful completions are recorded as pi usage entries (DMN-1653), not messages
 * (pi 1.9 `docs/session-format.md#usageentry`).
 */

import type { Api, ImageContent, Model } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { type AvailableSlashCommand, compactionResult, wireEvent } from "@omfp/core";
import type { Withdrawn } from "../../agent/conversation.ts";
import { type QueueEdit, type SessionFacts, Sessions, TITLE_TIMEOUT_MS } from "../../agent/operations.ts";
import { serve } from "../../capability.ts";
import { RpcFailure } from "../../rpc.ts";
import { historyEvent, type PiMessage } from "../adapter.ts";
import { contextUsage } from "../context-usage.ts";
import type { ThreadFeature, ThreadHostContext } from "../feature.ts";
import { isModelBlocked, requireUsableModel } from "./models.ts";
import { TITLE_INSTRUCTIONS } from "./session-ops/api.ts";

/** A title is a few words. */
const TITLE_MAX_TOKENS = 64;
/** Parts of a model id that mark a provider's small models, most wanted first. */
const SMALL_MODELS = ["haiku", "mini", "flash", "nano", "small", "lite"];

/** A bound extension API per host, and its last known commands for the gap between shutdown and start on reload. */
const COMMANDS = new WeakMap<ThreadHostContext, { api: ExtensionAPI | undefined; snapshot: AvailableSlashCommand[] }>();

export const sessionOps: ThreadFeature = {
  name: "session-ops",
  extension(pi, host) {
    pi.on("session_start", () => {
      COMMANDS.set(host, { api: pi, snapshot: commandInventory(pi) });
    });
    pi.on("session_shutdown", () => {
      const current = COMMANDS.get(host);
      if (current?.api === pi) current.api = undefined;
    });
  },
  attach(host) {
    const endpoint = host.endpoint;
    const commands = () => slashCommands(host);
    host.session().subscribe((event) => {
      const noted = QUEUE_NOTES.get(host.session());
      if (event.type !== "queue_update" || noted === undefined) return;
      resizeNotes(noted.steering, event.steering.length);
      resizeNotes(noted.followUp, event.followUp.length);
    });
    serve(endpoint, Sessions, {
      queueRemove: async ({ message, queue }) => {
        const taken = await editQueue(host.session(), queue, message, () => {});
        return taken.images?.length ? { removed: true, images: taken.images } : { removed: true };
      },
      queuePromote: async ({ message }) => {
        await editQueue(host.session(), "followUp", message, (queued, taken) => queued.steering.push(taken));
        return { promoted: true };
      },
      compact: async ({ instructions }) => {
        requireUsableModel(host);
        return compactionResult(await host.session().compact(instructions));
      },
      tree: () => {
        const manager = host.session().sessionManager;
        return { tree: manager.getTree(), leafId: manager.getLeafId() };
      },
      navigate: async ({ entryId, summarize, instructions }) => {
        if (summarize === true) requireUsableModel(host);
        const session = host.session();
        requireEntry(session, entryId);
        const result = await session.navigateTree(entryId, {
          ...(summarize === undefined ? {} : { summarize }),
          ...(instructions === undefined ? {} : { customInstructions: instructions }),
        });
        if (!result.cancelled && result.aborted !== true) sendHistory(host);
        return result;
      },
      label: ({ entryId, label }) => {
        const session = host.session();
        requireEntry(session, entryId);
        session.sessionManager.appendLabelChange(entryId, label?.trim() || undefined);
        return null;
      },
      commands: () => ({ commands: commands() }),
      bash: (params) => bash(host, params),
      facts: () => facts(host),
      title: async ({ context }) => ({ title: (await generateTitle(host, context)) ?? null }),
    });
    host.emit({ kind: "commands", commands: commands() });
  },
};

/** A queued message: its text as pi queued it, and its images. */
interface Queued {
  text: string;
  images: ImageContent[] | undefined;
  literal: boolean;
}

type QueueNote = Omit<Queued, "text">;

/**
 * The images and literal-steering flag of each queued message, oldest first: pi's queue gives back texts only
 * (`clearQueue`). Undefined slots account for messages not queued through the daemon.
 */
const QUEUE_NOTES = new WeakMap<AgentSession, Record<QueueEdit["queue"], (QueueNote | undefined)[]>>();

/** pi delivers from the front and adds new messages at the end. */
function resizeNotes(notes: (QueueNote | undefined)[], length: number): void {
  if (notes.length > length) notes.splice(0, notes.length - length);
  while (notes.length < length) notes.push(undefined);
}

/** Notes the fields pi's queue does not give back for the message just queued in `queue`. */
export function noteQueued(
  session: AgentSession,
  queue: QueueEdit["queue"],
  images: ImageContent[] | undefined,
  literal = false,
): void {
  let noted = QUEUE_NOTES.get(session);
  if (noted === undefined) {
    noted = { steering: [], followUp: [] };
    QUEUE_NOTES.set(session, noted);
  }
  const notes = noted[queue];
  const messages = queue === "steering" ? session.getSteeringMessages() : session.getFollowUpMessages();
  resizeNotes(notes, messages.length);
  const at = notes.lastIndexOf(undefined);
  if (at >= 0) notes[at] = { images, literal };
}

/**
 * PRT-622: enqueue without input hooks or command/template expansion. In pinned pi, public `steer` runs
 * those hooks and expands templates; the private `_queueSteer` appends to both queues synchronously before its
 * promise resolves. Keep this dependency in one place and fail closed if the primitive goes away.
 */
export async function queueLiteralSteer(
  session: AgentSession,
  text: string,
  images: ImageContent[] | undefined,
): Promise<void> {
  const literalQueue = session as unknown as { _queueSteer?: (text: string, images?: ImageContent[]) => Promise<void> };
  if (typeof literalQueue._queueSteer !== "function")
    throw new RpcFailure("internal", "literal steering unavailable in pi");
  const length = session.getSteeringMessages().length;
  const queued = literalQueue._queueSteer(text, images);
  // Pin the literal note to its slot before another message can be added.
  if (session.getSteeringMessages().length > length) noteQueued(session, "steering", images, true);
  await queued;
}

/** A conversation's `stop` with pi: its queue cleared, its run and the user's own command aborted (DMN-1068, DMN-2145). */
export async function stop(session: AgentSession): Promise<Withdrawn> {
  const steering: Queued[] = [];
  const followUp: Queued[] = [];
  const drain = () => {
    const taken = takeQueue(session);
    steering.push(...taken.steering);
    followUp.push(...taken.followUp);
  };
  drain();
  await session.abort();
  // The user's own `!command` is no run of the agent: pi aborts it apart (DMN-1190).
  session.abortBash();
  // A `say()` that entered preflight right before `stopping` was set may finish while `abort()` unwinds,
  // queueing a late draft or starting a turn. Drain and settle until idle and empty so nothing is stranded.
  while (session.isStreaming || session.pendingMessageCount > 0) {
    drain();
    if (session.isStreaming) await session.abort();
    session.abortBash();
  }
  const restored = ({ text, images }: Queued) => (images === undefined ? { text } : { text, images });
  return { soon: steering.map(restored), after: followUp.map(restored) };
}

/** Clears `session`'s queue and answers its messages with their notes, in order. */
function takeQueue(session: AgentSession): Record<QueueEdit["queue"], Queued[]> {
  const noted = QUEUE_NOTES.get(session) ?? { steering: [], followUp: [] };
  QUEUE_NOTES.delete(session);
  const texts = session.clearQueue();
  const paired = (queue: QueueEdit["queue"]) =>
    texts[queue].map((text, at) => {
      const note = noted[queue][at];
      return { text, images: note?.images, literal: note?.literal ?? false };
    });
  return { steering: paired("steering"), followUp: paired("followUp") };
}

/**
 * Takes the first `message` out of `queue` and queues the messages again with their images, `change` applied to the
 * rest with the message taken (pi's queue has no edit: it is cleared and filled again in order); `not_found`, the
 * queue unchanged, when `message` is not queued there.
 */
async function editQueue(
  session: AgentSession,
  queue: QueueEdit["queue"],
  message: string,
  change: (queued: Record<QueueEdit["queue"], Queued[]>, taken: Queued) => void,
): Promise<Queued> {
  const queued = takeQueue(session);
  const at = queued[queue].findIndex(({ text }) => text === message);
  const [taken] = at >= 0 ? queued[queue].splice(at, 1) : [];
  if (taken !== undefined) change(queued, taken);
  for (const { text, images, literal } of queued.steering) {
    if (literal) await queueLiteralSteer(session, text, images);
    else {
      await session.steer(text, images);
      noteQueued(session, "steering", images);
    }
  }
  for (const { text, images } of queued.followUp) {
    await session.followUp(text, images);
    noteQueued(session, "followUp", images);
  }
  if (taken === undefined) throw new RpcFailure("not_found", `\`${message}\` is not queued`);
  return taken;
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

/** Pi's command inventory, without extension source paths on the wire. */
function slashCommands(host: ThreadHostContext): AvailableSlashCommand[] {
  const current = COMMANDS.get(host);
  if (current === undefined) return [];
  if (current.api !== undefined) current.snapshot = commandInventory(current.api);
  return current.snapshot;
}

function commandInventory(pi: ExtensionAPI): AvailableSlashCommand[] {
  return pi.getCommands().map(({ name, source, description }) => ({
    name,
    source,
    ...(description === undefined ? {} : { description }),
  }));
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
    role: "bashExecution" as const,
    command: params.command,
    output: result.output,
    exitCode: result.exitCode,
    cancelled: result.cancelled,
    truncated: result.truncated,
    ...(result.fullOutputPath === undefined ? {} : { fullOutputPath: result.fullOutputPath }),
    timestamp: Date.now(),
    excludeFromContext,
  };
  host.emit(wireEvent({ type: "message_end", message }));
  const { exitCode, ...output } = result;
  return exitCode === undefined ? output : { ...output, exitCode };
}

function facts(host: ThreadHostContext): SessionFacts {
  const session = host.session();
  const stats = session.getSessionStats();
  const blocked = isModelBlocked(host);
  const context = blocked ? undefined : contextUsage(session);
  const model = blocked ? undefined : session.model;
  return {
    sessionId: session.sessionId,
    sessionFile: session.sessionFile ?? null,
    messageCount: session.messages.filter((message: PiMessage) => message.role !== "system").length,
    model: model === undefined ? null : `${model.provider}/${model.id}`,
    thinkingLevel: session.thinkingLevel,
    usage: {
      cost: stats.cost,
      tokens: stats.tokens,
      ...(context === undefined ? {} : { context }),
    },
  };
}

/** pi's result of a user bash. */
type BashResult = Awaited<ReturnType<AgentSession["executeBash"]>>;

/**
 * The model that titles a thread running `current`: a small model of its provider, else `current`; `undefined` when
 * the provider has no credentials. Asks pi's `checkAuth` so credential changes are visible without waiting for
 * an availability snapshot refresh.
 */
export async function titleModelFor(runtime: ModelRuntime, current: Model<Api>): Promise<Model<Api> | undefined> {
  if ((await runtime.checkAuth(current.provider)) === undefined) return undefined;
  return smallModel(runtime.getModels(current.provider)) ?? current;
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

/** Generates a title unless none may be generated (no credentials, a faux script without titles) or time runs out. */
async function generateTitle(host: ThreadHostContext, context: string): Promise<string | undefined> {
  if (isModelBlocked(host)) return undefined;
  const session = host.session();
  const sessionId = session.sessionId;
  const choice = host.init.model;
  if ("faux" in choice) {
    // The script's path comes from the thread's init data: only known at run time.
    const module: { default?: { titles?: unknown } } = await import(choice.faux);
    if (module.default?.titles !== true) return undefined;
  }
  const current = session.model;
  const model = current === undefined ? undefined : await titleModelFor(session.modelRuntime, current);
  if (model === undefined || host.session() !== session || session.sessionId !== sessionId) return undefined;
  const reply = await session.modelRuntime.completeSimple(
    model,
    {
      systemPrompt: TITLE_INSTRUCTIONS,
      messages: [{ role: "user", content: context, timestamp: Date.now() }],
    },
    { maxTokens: TITLE_MAX_TOKENS, signal: AbortSignal.timeout(TITLE_TIMEOUT_MS) },
  );
  // Out of time: no title this time, quietly (the previous one stays).
  if (reply.stopReason === "aborted") return undefined;
  if (reply.stopReason === "error") throw new Error(reply.errorMessage ?? "the title model failed");
  // The auxiliary completion can outlast an in-process session switch; don't write its usage into the new session.
  if (host.session() !== session || session.sessionId !== sessionId) return undefined;
  session.sessionManager.appendUsage("title", reply.provider, reply.responseModel ?? reply.model, reply.usage);
  return reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}
