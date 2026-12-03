/**
 * The subagents of one thread host (#396): child pi sessions running in the thread's own worker, in the background.
 *
 * - An `Owner` is a session that starts subagents: the thread's own session (depth 0) and every subagent. Its subagents'
 *   results go back to it: to a `task_wait` call waiting for them, else as a `subagent_result` custom message that
 *   starts a turn. A result that ends while the session's run streams is held until that run settled (a `task_wait`
 *   of the run may still take it then, so the session never reads it twice); those held together come as one message.
 * - A subagent is a pi session of its own: same cwd, model runtime and thread features as the thread (so the same
 *   tools, `task` included below the depth limit), its agent's system prompt (and the call's shared `context`)
 *   appended to pi's, its own session files in `<sessionDir>/subagents/<id>/`. Its first prompt is its task. It ends
 *   once its run settled with no subagent of its own still running and no result of theirs still being delivered; its
 *   result is its last assistant message.
 * - Every step reaches the thread's topic: `subagent_lifecycle` (started, then completed / failed / aborted),
 *   `subagent_progress` (tool calls, tokens, cost), and, for the calls of the thread's own session, a
 *   `tool_execution_update` of the `task` call whose `details` (`progress`, `results`, `async`) the task card reads.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  JsonObject,
  JsonValue,
  SubagentLifecyclePayload,
  SubagentLifecycleStatus,
  SubagentProgressPayload,
  ThreadEvent,
} from "@omfp/core";
import { RpcFailure } from "../../../rpc.ts";
import { extensionErrorEvent, promptFailureEvent } from "../../adapter.ts";
import type { ThreadFeature, ThreadHostContext } from "../../feature.ts";
import { bindThreadSession, SEARCH_TOOLS } from "../../session.ts";
import { type AgentDefinition, DEFAULT_AGENT, discoverAgents } from "./agents.ts";
import {
  heldWork,
  markSubagentHost,
  SUBAGENT_SESSIONS,
  SUBAGENTS_FEATURE,
  SubagentKernelMethods,
  type UserAgentsDir,
} from "./contract.ts";

/** Sessions at this depth (the thread's own is 0) start no subagents: they have no `task` tool. */
export const MAX_DEPTH = 2;
/** `customType` of the message that delivers a subagent's result to the session that started it. */
export const RESULT_MESSAGE = "subagent_result";
/** Recent tool calls a subagent's progress lists. */
const RECENT_TOOLS = 5;
/** Characters of a tool call's argument its activity line shows. */
const INTENT_CHARS = 80;

export type SubagentStatus = "running" | "completed" | "failed" | "aborted";

/** One item of a `task` call. */
export interface TaskItem {
  task: string;
  agent?: string;
  name?: string;
  model?: string;
}

/** Installs the subagent tools in a session's inline extension (`tools.ts`); given to the registry to break a cycle. */
export type ToolInstaller = (
  pi: Parameters<NonNullable<ThreadFeature["extension"]>>[0],
  registry: Subagents,
  owner: Owner,
) => void;

/** A `task_wait` call waiting for the next result of some subagents. */
interface Waiter {
  ids: ReadonlySet<string> | undefined;
  resolve(subagent: Subagent): void;
}

/** A session that starts subagents: where their results go. */
export class Owner {
  readonly running = new Set<Subagent>();
  /** Results being delivered as messages: each resolves once the turn it started ended. */
  readonly #deliveries = new Set<Promise<void>>();
  readonly #waiters: Waiter[] = [];
  #changed = Promise.withResolvers<void>();
  /** A cancelled owner gets no more results. */
  closed = false;
  /** Why a delivery failed, for a subagent owner: its run fails with it. */
  failure: string | undefined;

  constructor(
    readonly depth: number,
    readonly session: () => AgentSession,
    /** What its subagents' ids start with: `""` for the thread, `<id>.` for a subagent. */
    readonly prefix: string,
    /** The subagent this owner is, `undefined` for the thread's own session. */
    readonly subagent: Subagent | undefined,
  ) {}

  /** Resolves at the next change: a subagent ended, a delivery ended, a cancellation. */
  changed(): Promise<void> {
    return this.#changed.promise;
  }

  signal(): void {
    this.#changed.resolve();
    this.#changed = Promise.withResolvers<void>();
  }

  /** Whether results are still being delivered, or held for the end of the session's run. */
  get delivering(): boolean {
    return this.#deliveries.size > 0 || this.held.length > 0;
  }

  /** Results ended while the session's run streamed, to deliver once it settled unless a `task_wait` takes them. */
  readonly held: Subagent[] = [];
  #watching = false;

  /** Holds `subagent`'s result until the session's run settled, then calls `flush` (once per settle). */
  hold(subagent: Subagent, flush: () => void): void {
    this.held.push(subagent);
    if (this.#watching) return;
    this.#watching = true;
    this.session().subscribe((event) => {
      if (event.type === "agent_settled" && this.held.length > 0) flush();
    });
  }

  /** Takes the held results of the subagents `ids` (all when `undefined`): a `task_wait` hands them over. */
  take(ids: ReadonlySet<string> | undefined): Subagent[] {
    const taken = this.held.filter((subagent) => ids === undefined || ids.has(subagent.id));
    for (const subagent of taken) this.held.splice(this.held.indexOf(subagent), 1);
    if (taken.length > 0) this.signal();
    return taken;
  }

  /** Tracks `work` (a delivery or a prompt to the owner's session) until it ends. */
  track(work: Promise<void>, failed: (message: string) => void): void {
    const tracked = work
      .catch((error: unknown) => failed(error instanceof Error ? error.message : String(error)))
      .finally(() => {
        this.#deliveries.delete(tracked);
        this.signal();
      });
    this.#deliveries.add(tracked);
  }

  /** Waits for the next result of the subagents `ids` (any when `undefined`); `undefined` when `signal` aborts. */
  next(ids: ReadonlySet<string> | undefined, signal: AbortSignal | undefined): Promise<Subagent | undefined> {
    const { promise, resolve } = Promise.withResolvers<Subagent | undefined>();
    const waiter: Waiter = { ids, resolve };
    const abort = () => {
      this.#remove(waiter);
      resolve(undefined);
    };
    if (signal?.aborted === true) {
      resolve(undefined);
      return promise;
    }
    signal?.addEventListener("abort", abort, { once: true });
    waiter.resolve = (subagent) => {
      signal?.removeEventListener("abort", abort);
      resolve(subagent);
    };
    this.#waiters.push(waiter);
    return promise;
  }

  /** Hands `subagent`'s ended run to a `task_wait` waiting for it; `false` when none waits. */
  handToWaiter(subagent: Subagent): boolean {
    const waiter = this.#waiters.find((candidate) => candidate.ids === undefined || candidate.ids.has(subagent.id));
    if (waiter === undefined) return false;
    this.#remove(waiter);
    waiter.resolve(subagent);
    return true;
  }

  #remove(waiter: Waiter): void {
    const index = this.#waiters.indexOf(waiter);
    if (index >= 0) this.#waiters.splice(index, 1);
  }
}

/** The subagents of one `task` call, for its card. */
interface TaskCall {
  toolCallId: string;
  owner: Owner;
  members: Subagent[];
}

/** One subagent. */
export class Subagent {
  status: SubagentStatus = "running";
  session: AgentSession | undefined;
  /** The owner of the subagents it starts, and of the deliveries to its session. */
  own: Owner | undefined;
  /** Its session's extension API: the key of the work it still has coming (`heldWork`). */
  pi: object | undefined;
  output = "";
  error: string | undefined;
  cancelled = false;
  sessionFile: string | undefined;
  resolvedModel: string | undefined;
  toolCount = 0;
  recentTools: { tool: string; args: string }[] = [];
  tokens = 0;
  cost = 0;
  currentToolIntent: string | undefined;
  lastIntent: string | undefined;
  readonly startedAt = Date.now();
  endedAt: number | undefined;

  constructor(
    readonly id: string,
    readonly index: number,
    readonly definition: AgentDefinition,
    readonly task: string,
    readonly owner: Owner,
    readonly call: TaskCall,
    /** The key of its item in its `task` card: the item's `name`, else its position from 1. */
    readonly key: string,
  ) {}

  get description(): string {
    const line = this.task.trim().split("\n")[0] ?? "";
    return line.length > INTENT_CHARS ? `${line.slice(0, INTENT_CHARS - 1)}…` : line;
  }

  get durationMs(): number {
    return (this.endedAt ?? Date.now()) - this.startedAt;
  }
}

/** Why a `task` call was refused before any subagent started. */
export class Preflight extends Error {}

/** Every subagent of a thread host. */
export class Subagents {
  readonly all = new Map<string, Subagent>();
  readonly root: Owner;
  #index = 0;
  /** Where the user's agent definitions are, asked of the kernel once. */
  #userDir: Promise<string | undefined> | undefined;

  constructor(
    readonly host: ThreadHostContext,
    private readonly installTools: ToolInstaller,
  ) {
    this.root = new Owner(0, () => host.session(), "", undefined);
  }

  /**
   * The agent kinds usable now (their files are read again on every call). A kernel that does not answer where the
   * user's definitions are (`null`, or a failed call, asked again next time) leaves them out.
   */
  async agents(): Promise<Map<string, AgentDefinition>> {
    this.#userDir ??= this.host.callKernel(SubagentKernelMethods.userDir, {}).then(
      (result) => (result as UserAgentsDir | null)?.dir ?? undefined,
      () => {
        this.#userDir = undefined;
        return undefined;
      },
    );
    return discoverAgents(this.host.init.cwd, await this.#userDir);
  }

  /**
   * Starts one subagent per item, in the background, for the `task` call `toolCallId` of `owner`'s session; resolves
   * once they all started (or failed to). Throws `Preflight` when the call is invalid: nothing started then.
   */
  async spawn(owner: Owner, toolCallId: string, items: readonly TaskItem[], context: string | undefined) {
    const parent = owner.session();
    const parentModel = parent.model;
    if (parentModel === undefined) throw new Preflight("this session has no model to give its subagents");
    if (items.length === 0) throw new Preflight("`tasks` is empty: give at least one task");
    const agents = await this.agents();
    const names = new Set<string>();
    const planned = items.map((item, position) => {
      const task = item.task.trim();
      if (task === "") throw new Preflight(`task ${position + 1} is empty`);
      const kind = item.agent?.trim() || DEFAULT_AGENT;
      const definition = agents.get(kind);
      if (definition === undefined) {
        throw new Preflight(`unknown agent kind \`${kind}\`; available: ${[...agents.keys()].join(", ")}`);
      }
      const name = item.name?.trim() || undefined;
      if (name !== undefined) {
        if (names.has(name.toLowerCase())) throw new Preflight(`two tasks are named \`${name}\``);
        names.add(name.toLowerCase());
      }
      const model =
        item.model !== undefined && item.model.trim() !== ""
          ? exactModel(parent, parentModel, item.model.trim())
          : (agentModel(parent, parentModel, definition.model) ?? parentModel);
      if (model === undefined) throw new Preflight(`unknown model \`${item.model}\`: use \`provider/model-id\``);
      return { task, definition, name, model, key: name ?? String(position + 1) };
    });
    const call: TaskCall = { toolCallId, owner, members: [] };
    const started = await Promise.all(
      planned.map(async ({ task, definition, name, model, key }) => {
        const index = ++this.#index;
        const id = this.#uniqueId(owner.prefix, name ?? `${definition.name}-${index}`);
        const subagent = new Subagent(id, index, definition, task, owner, call, key);
        call.members.push(subagent);
        this.all.set(id, subagent);
        try {
          await this.#open(subagent, model, context);
        } catch (error) {
          subagent.error = error instanceof Error ? error.message : String(error);
        }
        return subagent;
      }),
    );
    for (const subagent of started) {
      owner.running.add(subagent);
      this.#lifecycle(subagent, "started");
      this.#progress(subagent);
    }
    this.#updateCard(call);
    for (const subagent of started) void this.#run(subagent);
    return { subagents: started, details: cardDetails(call) };
  }

  /** Steers a running subagent: into its run, or as a new prompt while it waits for its own subagents. */
  async steer(id: string, text: string): Promise<void> {
    const subagent = this.#running(id);
    const session = subagent.session;
    if (session === undefined || subagent.own === undefined) throw notRunning(id);
    if (session.isStreaming) {
      await session.steer(text, undefined, { source: "rpc" });
      return;
    }
    const own = subagent.own;
    own.track(session.prompt(text, { source: "rpc" }), (message) => {
      own.failure = message;
    });
  }

  /** Cancels a running subagent and the subagents it started; resolves once its run stopped. */
  async cancel(id: string): Promise<void> {
    await this.#cancel(this.#running(id));
  }

  async #cancel(subagent: Subagent): Promise<void> {
    if (subagent.status !== "running" || subagent.cancelled) return;
    subagent.cancelled = true;
    const own = subagent.own;
    if (own !== undefined) {
      own.closed = true;
      await Promise.all([...own.running].map((child) => this.#cancel(child)));
      own.signal();
    }
    await subagent.session?.abort();
  }

  #running(id: string): Subagent {
    const subagent = this.all.get(id);
    if (subagent === undefined || subagent.status !== "running") throw notRunning(id);
    return subagent;
  }

  /** An id no subagent of this thread had, also before a restart of its host: its session directory is new. */
  #uniqueId(prefix: string, name: string): string {
    const base = `${prefix}${name.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "agent"}`;
    const taken = (id: string) =>
      this.all.has(id) || existsSync(join(this.host.init.sessionDir, SUBAGENT_SESSIONS, id));
    let id = base;
    for (let n = 2; taken(id); n++) id = `${base}-${n}`;
    return id;
  }

  /** Creates the subagent's session: its features, its prompt, its session directory. */
  async #open(subagent: Subagent, model: Model<string>, context: string | undefined): Promise<void> {
    const init = this.host.init;
    const parent = subagent.owner.session();
    const depth = subagent.owner.depth + 1;
    const own = new Owner(depth, () => session, `${subagent.id}.`, subagent);
    subagent.own = own;
    let session: AgentSession;
    const host: ThreadHostContext = {
      init,
      endpoint: this.host.endpoint,
      emit: (event) => this.host.emit(event),
      callKernel: (method, params) => this.host.callKernel(method, params),
      session: () => {
        if (subagent.session === undefined) throw new Error(`subagent ${subagent.id} has no session yet`);
        return subagent.session;
      },
    };
    markSubagentHost(host);
    const childFeature: ThreadFeature = {
      name: SUBAGENTS_FEATURE,
      extension: (pi) => {
        subagent.pi = pi;
        if (depth < MAX_DEPTH) this.installTools(pi, this, own);
      },
    };
    // Imported here: the feature list includes this feature, so a static import would be an import cycle.
    const { THREAD_FEATURES } = await import("../index.ts");
    const features = THREAD_FEATURES.map((feature) => (feature.name === SUBAGENTS_FEATURE ? childFeature : feature));
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
    const appended = [
      subagent.definition.systemPrompt,
      context === undefined || context.trim() === "" ? "" : `# Shared context\n\n${context.trim()}`,
    ].filter((part) => part !== "");
    const resourceLoader = new DefaultResourceLoader({
      cwd: init.cwd,
      agentDir: init.agentDir,
      settingsManager,
      extensionFactories: [
        {
          name: "omfp",
          factory: (pi) => {
            for (const feature of features) feature.extension?.(pi, host);
          },
        },
      ],
      appendSystemPromptOverride: (base) => [...base, ...appended],
    });
    await resourceLoader.reload();
    const sessionManager = SessionManager.create(init.cwd, join(init.sessionDir, SUBAGENT_SESSIONS, subagent.id));
    // An agent kind's `tools` is its whole tool set; without one it gets the thread's (pi's defaults and search tools).
    const tools = subagent.definition.tools ?? [...SEARCH_TOOLS];
    ({ session } = await createAgentSession({
      cwd: init.cwd,
      agentDir: init.agentDir,
      modelRuntime: parent.modelRuntime,
      model,
      settingsManager,
      resourceLoader,
      sessionManager,
      tools,
    }));
    subagent.session = session;
    subagent.sessionFile = sessionManager.getSessionFile();
    subagent.resolvedModel = `${model.provider}/${model.id}`;
    session.subscribe((event) => this.#observe(subagent, event));
    await bindThreadSession(session, (error) => this.host.emit(extensionErrorEvent(error)));
  }

  /** Runs the subagent's task to its end, then reports and delivers its result. */
  async #run(subagent: Subagent): Promise<void> {
    const session = subagent.session;
    const own = subagent.own;
    if (session !== undefined && own !== undefined && subagent.error === undefined && !subagent.cancelled) {
      try {
        await session.prompt(subagent.task, { source: "rpc" });
        await settle(subagent, own, session);
      } catch (error) {
        subagent.error = error instanceof Error ? error.message : String(error);
      }
    }
    this.#finish(subagent);
  }

  #finish(subagent: Subagent): void {
    const last = subagent.session?.messages.findLast((message) => message.role === "assistant");
    subagent.output = last === undefined ? "" : messageText(last.content).trim();
    if (subagent.cancelled) subagent.status = "aborted";
    else if (subagent.error !== undefined) subagent.status = "failed";
    else if (last?.stopReason === "error") {
      subagent.status = "failed";
      subagent.error = last.errorMessage ?? "the model failed";
    } else if (last?.stopReason === "aborted") subagent.status = "aborted";
    else subagent.status = "completed";
    subagent.endedAt = Date.now();
    subagent.currentToolIntent = undefined;
    const owner = subagent.owner;
    owner.running.delete(subagent);
    this.#lifecycle(subagent, subagent.status);
    this.#progress(subagent);
    this.#updateCard(subagent.call);
    subagent.session?.dispose();
    this.#deliver(subagent);
    owner.signal();
  }

  /** Gives the ended subagent's result to the session that started it. */
  #deliver(subagent: Subagent): void {
    const owner = subagent.owner;
    if (owner.handToWaiter(subagent) || owner.closed) return;
    // Into a streaming run pi would queue it as a follow-up, which a `task_wait` of the run could not take back.
    if (owner.session().isStreaming) owner.hold(subagent, () => this.#send(owner, owner.take(undefined)));
    else this.#send(owner, [subagent]);
  }

  /** Delivers the results of `subagents` to `owner`'s session as one message, which starts a turn. */
  #send(owner: Owner, subagents: readonly Subagent[]): void {
    if (owner.closed || subagents.length === 0) return;
    const records = subagents.map((subagent) => resultRecord(subagent, subagent.id));
    // A microtask later: inside `agent_settled` pi would defer the turn, so the delivery would end before it ran.
    const delivery = Promise.resolve().then(() =>
      owner.session().sendCustomMessage(
        {
          customType: RESULT_MESSAGE,
          content: subagents.map(resultText).join("\n\n"),
          display: true,
          details: records.length === 1 && records[0] !== undefined ? records[0] : { results: records },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      ),
    );
    owner.track(delivery, (message) => {
      if (owner.subagent === undefined) this.host.emit(promptFailureEvent(message));
      else owner.failure = message;
    });
  }

  #observe(subagent: Subagent, event: AgentSessionEvent): void {
    switch (event.type) {
      case "tool_execution_start": {
        if (event.parentToolCallId !== undefined) return;
        const intent = toolIntent(event.toolName, event.args);
        subagent.toolCount++;
        subagent.currentToolIntent = intent;
        subagent.recentTools = [...subagent.recentTools, { tool: event.toolName, args: intent }].slice(-RECENT_TOOLS);
        this.#progress(subagent);
        return;
      }
      case "tool_execution_end":
        if (event.parentToolCallId !== undefined) return;
        subagent.lastIntent = subagent.currentToolIntent ?? subagent.lastIntent;
        subagent.currentToolIntent = undefined;
        this.#progress(subagent);
        return;
      case "message_end": {
        const message = event.message;
        if (message.role !== "assistant") return;
        subagent.tokens += message.usage.totalTokens;
        subagent.cost += message.usage.cost.total;
        this.#progress(subagent);
        return;
      }
      default:
        return;
    }
  }

  #lifecycle(subagent: Subagent, status: SubagentLifecycleStatus): void {
    const payload: SubagentLifecyclePayload = {
      id: subagent.id,
      agent: subagent.definition.name,
      agentSource: subagent.definition.source,
      status,
      index: subagent.index,
      description: subagent.description,
      parentToolCallId: subagent.call.toolCallId,
      ...(subagent.sessionFile === undefined ? {} : { sessionFile: subagent.sessionFile }),
    };
    this.host.emit({ kind: "subagent_lifecycle", payload });
  }

  #progress(subagent: Subagent): void {
    const payload: SubagentProgressPayload = {
      index: subagent.index,
      agent: subagent.definition.name,
      agentSource: subagent.definition.source,
      task: subagent.task,
      assignment: subagent.task,
      progress: progressRecord(subagent, subagent.id),
      parentToolCallId: subagent.call.toolCallId,
      ...(subagent.sessionFile === undefined ? {} : { sessionFile: subagent.sessionFile }),
    };
    this.host.emit({ kind: "subagent_progress", payload });
    if (subagent.status === "running") this.#updateCard(subagent.call);
  }

  /** Updates the card of a `task` call of the thread's own session (other sessions' calls are not in its topic). */
  #updateCard(call: TaskCall): void {
    if (call.owner !== this.root) return;
    const details = cardDetails(call);
    const event = {
      type: "tool_execution_update",
      toolCallId: call.toolCallId,
      toolName: "task",
      partialResult: { content: [{ type: "text", text: cardText(call) }], details },
    } satisfies Extract<ThreadEvent, { kind: "pi" }>["event"];
    this.host.emit({ kind: "pi", event });
  }

  /** What `thread.subagents` answers. */
  snapshot(): { subagents: JsonObject[] } {
    return {
      subagents: [...this.all.values()].map((subagent) => ({
        id: subagent.id,
        index: subagent.index,
        agent: subagent.definition.name,
        agentSource: subagent.definition.source,
        status: subagent.status,
        description: subagent.description,
        task: subagent.task,
        assignment: subagent.task,
        parentToolCallId: subagent.call.toolCallId,
        ...(subagent.sessionFile === undefined ? {} : { sessionFile: subagent.sessionFile }),
        progress: progressRecord(subagent, subagent.id),
      })),
    };
  }
}

/**
 * Waits until the subagent's session is done: its run settled, none of its own subagents runs, no result of theirs is
 * still being delivered (a delivery starts a turn that may start more) and no other work it has coming (its background
 * jobs, AGT-393) is left. Returns at once when cancelled.
 */
async function settle(subagent: Subagent, own: Owner, session: AgentSession): Promise<void> {
  for (;;) {
    if (subagent.cancelled) return;
    if (own.failure !== undefined) throw new Error(own.failure);
    const held = subagent.pi === undefined ? [] : heldWork(subagent.pi);
    if (own.running.size > 0 || own.delivering || held.length > 0) {
      await Promise.race([own.changed(), ...held]);
      continue;
    }
    await session.waitForIdle();
    if (
      own.running.size === 0 &&
      !own.delivering &&
      (subagent.pi === undefined || heldWork(subagent.pi).length === 0)
    ) {
      return;
    }
  }
}

function notRunning(id: string): RpcFailure {
  return new RpcFailure("not_found", `no subagent \`${id}\` is running`);
}

/** `provider/id`, else an id of the parent's provider; `undefined` when the catalog has neither. */
function exactModel(parent: AgentSession, parentModel: Model<string>, selector: string): Model<string> | undefined {
  const runtime = parent.modelRuntime;
  const slash = selector.indexOf("/");
  if (slash > 0) return runtime.getModel(selector.slice(0, slash), selector.slice(slash + 1));
  return runtime.getModel(parentModel.provider, selector);
}

/**
 * The model of an agent definition: exact (`exactModel`), else the newest Anthropic model whose id has the selector
 * (Claude Code's `sonnet`, `opus`, `haiku`); `undefined` (inherit) when nothing matches.
 */
function agentModel(
  parent: AgentSession,
  parentModel: Model<string>,
  selector: string | undefined,
): Model<string> | undefined {
  if (selector === undefined) return undefined;
  const exact = exactModel(parent, parentModel, selector);
  if (exact !== undefined) return exact;
  const alias = selector.toLowerCase();
  const ids = parent.modelRuntime
    .getAllModels("anthropic")
    .map((model) => model.id)
    .filter((id) => id.includes(alias))
    .sort();
  const newest = ids.at(-1);
  return newest === undefined ? undefined : parent.modelRuntime.getModel("anthropic", newest);
}

/** The text of a message's content. */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block: unknown) =>
      typeof block === "object" && block !== null && "type" in block && block.type === "text" && "text" in block
        ? String(block.text)
        : "",
    )
    .join("");
}

/** A tool call as an activity line: its name and its first string argument, cut. */
function toolIntent(toolName: string, args: unknown): string {
  const values = typeof args === "object" && args !== null ? Object.values(args) : [];
  const first = values.find((value): value is string => typeof value === "string" && value.trim() !== "");
  if (first === undefined) return toolName;
  const line = first.trim().split("\n")[0] ?? "";
  return `${toolName} ${line.length > INTENT_CHARS ? `${line.slice(0, INTENT_CHARS - 1)}…` : line}`;
}

/** The progress record of a subagent (`id` as given: its id for events, its card key for the card). */
function progressRecord(subagent: Subagent, id: string): JsonObject {
  return {
    id,
    subagentId: subagent.id,
    agent: subagent.definition.name,
    status: subagent.status,
    description: subagent.description,
    task: subagent.task,
    toolCount: subagent.toolCount,
    recentTools: subagent.recentTools,
    tokens: subagent.tokens,
    cost: subagent.cost,
    durationMs: subagent.durationMs,
    ...(subagent.resolvedModel === undefined ? {} : { resolvedModel: subagent.resolvedModel }),
    ...(subagent.currentToolIntent === undefined ? {} : { currentToolIntent: subagent.currentToolIntent }),
    ...(subagent.lastIntent === undefined ? {} : { lastIntent: subagent.lastIntent }),
  };
}

/** The result record of an ended subagent, as `task` cards and `task_wait` details carry it. */
export function resultRecord(subagent: Subagent, id: string): JsonObject {
  return {
    id,
    subagentId: subagent.id,
    // Where its card shows it, also for a card rebuilt from the transcript after a restart (AGT-389).
    parentToolCallId: subagent.call.toolCallId,
    key: subagent.key,
    agent: subagent.definition.name,
    status: subagent.status,
    exitCode: subagent.status === "completed" ? 0 : 1,
    aborted: subagent.status === "aborted",
    output: subagent.output,
    durationMs: subagent.durationMs,
    usage: { totalTokens: subagent.tokens, cost: { total: subagent.cost } },
    ...(subagent.error === undefined ? {} : { error: subagent.error }),
    ...(subagent.lastIntent === undefined ? {} : { lastIntent: subagent.lastIntent }),
    ...(subagent.sessionFile === undefined ? {} : { sessionFile: subagent.sessionFile }),
  };
}

/** What the session that started an ended subagent reads of it. */
export function resultText(subagent: Subagent): string {
  const head = `Subagent \`${subagent.id}\` (${subagent.definition.name})`;
  const seconds = (subagent.durationMs / 1000).toFixed(1);
  const output = subagent.output === "" ? "(no output)" : subagent.output;
  switch (subagent.status) {
    case "completed":
      return `${head} completed in ${seconds}s:\n\n${output}`;
    case "aborted":
      return `${head} was cancelled after ${seconds}s. Its output so far:\n\n${output}`;
    default:
      return `${head} failed after ${seconds}s: ${subagent.error ?? "unknown error"}\n\nIts output so far:\n\n${output}`;
  }
}

/** The `details` of a `task` call: its subagents' progress and results, and their aggregate state. */
function cardDetails(call: TaskCall): JsonObject {
  const ended = call.members.filter((subagent) => subagent.status !== "running");
  const state = call.members.some((subagent) => subagent.status === "running")
    ? "running"
    : call.members.some((subagent) => subagent.status === "failed")
      ? "failed"
      : call.members.every((subagent) => subagent.status === "aborted")
        ? "cancelled"
        : "completed";
  const cost = call.members.reduce((sum, subagent) => sum + subagent.cost, 0);
  const details: Record<string, JsonValue> = {
    progress: call.members.map((subagent) => progressRecord(subagent, subagent.key)),
    results: ended.map((subagent) => resultRecord(subagent, subagent.key)),
    async: { state, jobId: call.toolCallId, type: "task" },
    usage: { cost: { total: cost } },
  };
  return details;
}

function cardText(call: TaskCall): string {
  return call.members
    .map((subagent) => `- \`${subagent.id}\` (${subagent.definition.name}): ${subagent.status}`)
    .join("\n");
}
