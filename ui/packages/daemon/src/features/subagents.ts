/**
 * Subagents as child threads (#396, AGT-380..AGT-385, AGT-420..AGT-425). A `task` call of a thread's agent
 * (`subagents.start`, `pi/features/subagents/tools.ts`) creates one child thread per task: a normal thread of the
 * parent's workspace, one level deeper (`agents.maxDepth`), with the parent's approval mode, the item's or its agent
 * kind's model (else the parent's, else the workspace's `agents.model`, DMN-1362), its agent kind's prompt and tools (`ThreadInit.agent`, stored here, so a restarted
 * host runs the same), the topmost parent's `local://` folder, read-only for windows unless the item asks for an
 * interactive one. Its task is its first prompt. An item's `effort` is its thinking level (AGT-529); its `budget` caps
 * its model requests softly (AGT-467): at the workspace's `agents.subagents.budgetNoticePercent` of it (100) a request
 * that goes on gets one wrap-up notice (a steer), at `budgetStopPercent` (150) the child's run is aborted and it ends
 * `aborted`, its result saying why.
 *
 * The kernel follows each child until it ends: its host failed (`failed`), it was stopped or deleted (`aborted`), or
 * the run of its task settled with nothing left on its way (no prompt in flight, no question waiting, no child of its
 * own running or with a result still to read, no background job of its agent running or with an end its agent has not
 * read yet): its last assistant message is its result (`failed` / `aborted` when the model's reply says so). Then
 *
 * - the parent's `task` card hears it (a `tool_execution_update` of the call, PRT-391), as it hears each tool call of
 *   the child (`progress`);
 * - its result reaches the parent once (AGT-382, AGT-383): a `task_wait` waiting for it (`subagents.wait`); else, unless
 *   the parent is archived, a `subagent_result` message (`subagents.deliver`) that starts a turn of its agent (its
 *   host started when needed) once the parent's run settled and the turn of an earlier delivery ended, the results
 *   ending meanwhile together in one message, unless a `task_wait` took them first;
 * - it is archived (AGT-425): a read-only child at once, an interactive one unless a window sent it something (the
 *   user took it over).
 *
 * A child the last run left unfinished is followed again once the interrupted turns were resumed at start
 * (`threads.autoResume`, DMN-1228): one whose host then runs goes on; any other ends `aborted` (nothing will run it),
 * so no `task_wait` and no archive of its parent waits for it. A parent whose own turn was interrupted gets its
 * children's results once its turn goes on (resumed, or any message), not as a message that would resume it.
 *
 * Archiving or deleting a parent while children of it run is the same `conflict` as its agent's running jobs
 * (`threads/manage.ts`, `runningChildren`); its finished children go with it. Thread hosts ask `subagents.user_dir`
 * where the user's agent definitions are (`<config>/agents`).
 */

import { dirname, join } from "node:path";
import { isObject, type JsonObject, type ThreadEvent, type ThreadState } from "@omfp/core";
import type { ChildAgent } from "../contracts.ts";
import type { CallContext, KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import type { Migrations } from "../kernel/store.ts";
import { LONG_CALL_DEADLINE_MS, type ThreadRuntime } from "../kernel/threads.ts";
import { SessionOps } from "../pi/features/session-ops/api.ts";
import {
  type Delivery,
  type RunningChildren,
  type StartAnswer,
  type StartItem,
  SubagentHostMethods,
  SubagentKernelMethods,
  type UserAgentsDir,
  type WaitAnswer,
} from "../pi/features/subagents/contract.ts";
import { RpcFailure } from "../rpc.ts";
import { lastAssistantText, SettledTimes, WaitCancels } from "./agents/wait.ts";
import { approvalMode, rememberApprovalMode } from "./approvals.ts";
import {
  copyStoredChoice,
  creationAgents,
  rememberCreatedChoice,
  rememberCreatedThinking,
  rememberWorkspaceChoice,
} from "./auth/models.ts";
import { agentJobsOf } from "./jobs.ts";
import { hasPendingWork } from "./lifecycle.ts";
import { resumedAtStart } from "./threads/interrupted.ts";
import { checkChildDepth, onWindowMessage, promptThread } from "./threads.ts";

const MIGRATIONS = [
  `CREATE TABLE subagents (
    thread_id TEXT PRIMARY KEY,
    parent_id TEXT NOT NULL,
    tool_call_id TEXT NOT NULL,
    key TEXT NOT NULL,
    agent TEXT NOT NULL,
    task TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    status TEXT,
    result TEXT,
    delivered INTEGER NOT NULL DEFAULT 0,
    user_messaged INTEGER NOT NULL DEFAULT 0
  )`,
  "ALTER TABLE subagents ADD COLUMN budget INTEGER",
  "ALTER TABLE subagents ADD COLUMN effort TEXT",
  "ALTER TABLE subagents ADD COLUMN root_id TEXT",
];

/** What the store runs for it (`Feature.migrations`). */
export const migrations: Migrations = { subagents: MIGRATIONS };

/** Without the workspace's `agents.subagents`: the share of a `budget` (%) at which a child is told to wrap up… */
const DEFAULT_BUDGET_NOTICE_PERCENT = 100;
/** …and at which it is stopped. */
const DEFAULT_BUDGET_STOP_PERCENT = 150;

/** Characters of a tool call's argument its activity line shows. */
const INTENT_CHARS = 80;

type EndStatus = "completed" | "failed" | "aborted";

/** One child a `task` call started. */
interface Child {
  readonly threadId: string;
  readonly parentId: string;
  /** The thread whose `local://` folder it shares: its tree's root when it started, deleted or not (AGT-424). */
  readonly rootId: string;
  readonly toolCallId: string;
  /** Its key in the call's card. */
  readonly key: string;
  readonly agent: ChildAgent;
  readonly task: string;
  readonly startedAt: number;
  /** `null` while it runs. */
  status: EndStatus | null;
  /** Its result record, once it ended. */
  result: JsonObject | null;
  /** Its result reached its parent (a `task_wait` or a message). */
  delivered: boolean;
  /** A window sent it something: the user owns it (AGT-425). */
  userMessaged: boolean;
  /**
   * Its task was accepted: from then on it may end. A child an earlier daemon left unfinished may once recovery
   * followed it again (its host starting before its resumed turn does not end it).
   */
  begun: boolean;
  /** The prompt of its task, when this daemon sent it (`omfp_thread_wait`'s machinery, AGT-345). */
  promptId: string | undefined;
  toolCount: number;
  currentToolIntent: string | undefined;
  lastIntent: string | undefined;
  /** Soft cap on its model requests (AGT-467). */
  readonly budget: number | undefined;
  /** Its thinking level, when its `task` item chose one (AGT-529). */
  readonly effort: string | undefined;
  /** Its model requests so far; `undefined` until this daemon counted one (then counted from its transcript). */
  requests: number | undefined;
  /** It got its wrap-up notice. */
  noticed: boolean;
}

/** A child as stored. */
interface StoredChild {
  threadId: string;
  parentId: string;
  toolCallId: string;
  key: string;
  agent: string;
  task: string;
  startedAt: number;
  status: EndStatus | null;
  result: string | null;
  delivered: number;
  userMessaged: number;
  budget: number | null;
  effort: string | null;
  /** `null` in rows stored before the column. */
  rootId: string | null;
}

/** A `subagents.wait` call waiting for the next result of some children. */
interface Waiter {
  readonly matches: (child: Child) => boolean;
  resolve(children: Child[] | undefined): void;
}

const registries = new WeakMap<KernelContext, Subagents>();

/**
 * The child threads of `threadId` still running (AGT-424): a child `task` started that has not ended, any child a
 * background job of whose agent runs (also once its host stopped: a plain `thread.stop` keeps its jobs), or any child
 * whose host has work under way — a `threads.create` child or an interactive child the user continued after its task
 * ended: its turn runs, a prompt is on its way or it waits for the user.
 */
export function runningChildren(k: KernelContext, threadId: string): ThreadRuntime[] {
  const registry = registries.get(k);
  const jobs = agentJobsOf(k);
  return k.threads.list().filter((thread) => {
    if (thread.row.parentThreadId !== threadId) return false;
    if (registry?.children.get(thread.id)?.status === null) return true;
    if (jobs !== undefined && jobs.running(thread.id).length > 0) return true;
    return (
      thread.state.process.state === "running" &&
      (hasPendingWork(k, thread) || thread.needsAttention || registry?.inFlight(thread) === true)
    );
  });
}

/**
 * Whether `thread` has work on its way that its state does not show yet (DMN-1401): a prompt it accepted that has not
 * settled, or its children's results waiting for it or sent to it and not settled.
 */
export function awaitsWork(k: KernelContext, thread: ThreadRuntime): boolean {
  const registry = registries.get(k);
  return registry !== undefined && (registry.inFlight(thread) || registry.awaitsResults(thread.id));
}

/** The thread whose `local://` folder `task` child `threadId` shares (AGT-424); `undefined` for any other thread. */
export function localRootOf(k: KernelContext, threadId: string): string | undefined {
  return registries.get(k)?.children.get(threadId)?.rootId;
}

/**
 * Whether a `task` child still there shares thread `rootId`'s `local://` folder: deleting `rootId` while it keeps such
 * children running keeps the folder for them (AGT-424).
 */
export function sharesLocal(k: KernelContext, rootId: string): boolean {
  for (const child of registries.get(k)?.children.values() ?? []) {
    // A deleted child stays known until the next start.
    if (child.rootId === rootId && k.threads.get(child.threadId) !== undefined) return true;
  }
  return false;
}

/** What the kernel knows of the run of a child a `task` started: when it began, when it ended, its model requests. */
export interface ChildRun {
  startedAt: number;
  /** `undefined` while it runs. */
  endedAt: number | undefined;
  /** `undefined` until this daemon counted one. */
  requests: number | undefined;
}

/** The run of child thread `threadId`, when a `task` started it. */
export function childRun(k: KernelContext, threadId: string): ChildRun | undefined {
  const child = registries.get(k)?.children.get(threadId);
  if (child === undefined) return undefined;
  const duration = child.result?.durationMs;
  return {
    startedAt: child.startedAt,
    endedAt: typeof duration === "number" ? child.startedAt + duration : undefined,
    requests: child.requests,
  };
}

export function install(k: KernelContext): void {
  k.store.migrate("subagents", MIGRATIONS);
  const registry = new Subagents(k);
  registries.set(k, registry);
  /** The calling agent's thread; `unauthorized` for anyone else. */
  const agent = (call: CallContext, method: string): string => {
    if (call.principal.kind !== "agent") throw new RpcFailure("unauthorized", `\`${method}\` is for thread hosts`);
    return call.principal.threadId;
  };
  k.methods.define(SubagentKernelMethods.userDir, (_params, call): UserAgentsDir => {
    agent(call, SubagentKernelMethods.userDir);
    const configDir = k.paths.configDir;
    return { dir: configDir === undefined ? null : join(configDir, "agents") };
  });
  k.methods.define(SubagentKernelMethods.start, (raw, call) =>
    registry.start(agent(call, SubagentKernelMethods.start), raw),
  );
  k.methods.define(SubagentKernelMethods.wait, (raw, call) =>
    registry.wait(agent(call, SubagentKernelMethods.wait), raw),
  );
  k.methods.define(SubagentKernelMethods.running, (_params, call): RunningChildren => {
    const caller = agent(call, SubagentKernelMethods.running);
    return { threadIds: registry.reporting(caller).map((child) => child.threadId) };
  });
  k.methods.define(SubagentKernelMethods.waitCancel, (raw, call) => {
    const caller = agent(call, SubagentKernelMethods.waitCancel);
    registry.cancels.cancel(caller, new Params(SubagentKernelMethods.waitCancel, raw).string("waitId"));
    return {};
  });
}

/** The children of every thread, and the results on their way to their parents. */
class Subagents {
  readonly children = new Map<string, Child>();
  readonly cancels = new WaitCancels();
  readonly #settled: SettledTimes;
  /** The `subagents.wait` calls waiting, by the parent's thread id. */
  readonly #waiters = new Map<string, Set<Waiter>>();
  /** Parents a delivery started a turn of, until it settled: later results wait for it. */
  readonly #sending = new Set<string>();
  /** The daemon stops: hosts going away now end nothing. */
  #closing = false;

  /**
   * The children of `parentId` a `task` started whose result will still reach it (AGT-520): running, or ended with
   * their result not delivered yet. Children `threads.create` made, and `task` children the user continued after
   * their result came, report nothing to it.
   */
  reporting(parentId: string): Child[] {
    return [...this.children.values()].filter(
      (child) =>
        child.parentId === parentId &&
        this.k.threads.get(child.threadId) !== undefined &&
        (child.status === null || !child.delivered),
    );
  }

  constructor(private readonly k: KernelContext) {
    // Before this feature's own listener: its prompts' ends are known when that listener runs.
    this.#settled = new SettledTimes(k);
    const pending = this.#load();
    k.threads.onRestore(() => {
      const unfinished: Child[] = [];
      // Keep task order even when several children were created in the same millisecond.
      for (const [id, row] of pending) {
        const thread = k.threads.get(id);
        if (thread === undefined) continue;
        pending.delete(id);
        const child = this.#restore(thread, row);
        this.children.set(thread.id, child);
        if (child.status === null) unfinished.push(child);
      }
      // Restore agent metadata before any host starts, but judge the outcome only after the resume pass.
      if (unfinished.length > 0) void resumedAtStart(k).then(() => this.#recover(unfinished));
    });
    k.threads.extendInit((thread) => {
      const child = this.children.get(thread.id);
      if (child === undefined) return {};
      return {
        agent: child.agent,
        localDir: join(dirname(dirname(thread.sessionDir)), child.rootId, "sessions", "local"),
      };
    });
    k.threads.onEvent((thread, event) => this.#heard(thread, event));
    // A deleted child stays known until the next start: its result may still be on its way to its parent.
    k.threads.onStopped((thread, how) => {
      const child = this.children.get(thread.id);
      if (child?.status === null) this.#end(child, thread, "aborted", how === "remove" ? "deleted" : "stopped");
    });
    onWindowMessage(k, (thread) => {
      const child = this.children.get(thread.id);
      if (child === undefined || child.userMessaged) return;
      child.userMessaged = true;
      k.store.db.query("UPDATE subagents SET user_messaged = 1 WHERE thread_id = ?").run(child.threadId);
    });
    k.onStop(() => {
      this.#closing = true;
      for (const waiters of this.#waiters.values()) for (const waiter of waiters) waiter.resolve(undefined);
    });
  }

  /** Whether a prompt `thread` accepted is still on its way to settling ({@link SettledTimes.inFlight}). */
  inFlight(thread: ThreadRuntime): boolean {
    return this.#settled.inFlight(thread);
  }

  /** Whether results of `threadId`'s children wait for it: unsent, or sent and their turn not settled yet. */
  awaitsResults(threadId: string): boolean {
    return this.#sending.has(threadId) || this.#pending(threadId).length > 0;
  }

  /** Creates one child per task of the `task` call and sends each its task (AGT-380, AGT-422). */
  async start(caller: string, raw: unknown): Promise<StartAnswer> {
    const params = new Params(SubagentKernelMethods.start, raw);
    const toolCallId = params.string("toolCallId");
    const tasks = params.raw("tasks");
    if (!Array.isArray(tasks) || tasks.length === 0) throw params.invalid("`tasks` must be a non-empty array");
    // The default model of children whose parent has no choice stored (DMN-1362); read before the parent is checked,
    // so nothing happens to it between the check and its children.
    const agents = await creationAgents(this.k, this.k.threads.require(caller).row.workspaceId, {
      kind: "agent",
      threadId: caller,
    });
    const parent = this.k.threads.require(caller);
    checkChildDepth(parent);
    const mode = approvalMode(this.k, parent.id);
    const started = (tasks as StartItem[]).map((item) => {
      const thread = this.k.threads.create({
        workspaceId: parent.row.workspaceId,
        ...(item.title === undefined ? {} : { title: item.title }),
        client: `thread/${parent.id}`,
        createdBy: { kind: "thread", threadId: parent.id },
        parent: { threadId: parent.id, readOnly: item.readOnly },
      });
      rememberApprovalMode(this.k, thread.id, mode);
      // The item's model replaces the parent's; its thinking level stays unless the item gives `effort`.
      copyStoredChoice(this.k, parent.id, thread.id);
      if (item.model !== undefined) rememberCreatedChoice(this.k, thread.id, item.model);
      if (item.effort !== undefined) rememberCreatedThinking(this.k, thread.id, item.effort);
      // A parent that never had a choice stored (created before `agents.model`): the workspace's default (DMN-1362).
      rememberWorkspaceChoice(this.k, thread.id, agents);
      const child: Child = {
        threadId: thread.id,
        parentId: parent.id,
        // A parent that is a `task` child shares its recorded folder, which outlives a deleted ancestor's row.
        rootId: this.children.get(parent.id)?.rootId ?? rootOf(this.k, parent).id,
        toolCallId,
        key: item.key,
        agent: item.agent,
        task: item.task,
        startedAt: Date.now(),
        status: null,
        result: null,
        delivered: false,
        userMessaged: false,
        begun: false,
        promptId: undefined,
        toolCount: 0,
        currentToolIntent: undefined,
        lastIntent: undefined,
        budget: item.budget,
        effort: item.effort,
        requests: undefined,
        noticed: false,
      };
      this.k.store.db
        .query(
          `INSERT INTO subagents (thread_id, parent_id, tool_call_id, key, agent, task, started_at, budget, effort, root_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          child.threadId,
          child.parentId,
          toolCallId,
          child.key,
          JSON.stringify(child.agent),
          child.task,
          child.startedAt,
          child.budget ?? null,
          child.effort ?? null,
          child.rootId,
        );
      this.children.set(thread.id, child);
      return { thread, child };
    });
    this.#updateCard(parent.id, toolCallId);
    await Promise.all(
      started.map(async ({ thread, child }) => {
        try {
          child.promptId = (await promptThread(this.k, thread, { text: child.task })).promptId;
          child.begun = true;
          this.#check(child, thread);
        } catch (error) {
          this.#end(child, thread, "failed", error instanceof Error ? error.message : String(error));
        }
      }),
    );
    return {
      children: started.map(({ child }) => ({ threadId: child.threadId, key: child.key, agent: child.agent.name })),
      details: cardDetails(this.#members(parent.id, toolCallId)),
    };
  }

  /** `task_wait` (AGT-383). */
  async wait(caller: string, raw: unknown): Promise<WaitAnswer> {
    const params = new Params(SubagentKernelMethods.wait, raw);
    const rawIds = params.raw("ids");
    if (rawIds !== undefined && (!Array.isArray(rawIds) || !rawIds.every((id) => typeof id === "string"))) {
      throw params.invalid("`ids` must be an array of strings");
    }
    const ids = rawIds as string[] | undefined;
    const waitId = params.optionalString("waitId");
    const matches = (child: Child) => ids === undefined || ids.includes(child.threadId) || ids.includes(child.key);
    const mine = [...this.children.values()].filter((child) => child.parentId === caller && matches(child));
    const pending = mine.filter((child) => child.status !== null && !child.delivered);
    if (pending.length > 0) {
      this.#delivered(pending);
      return answer(pending, "");
    }
    if (mine.some((child) => child.status === null)) {
      const { promise, resolve } = Promise.withResolvers<Child[] | undefined>();
      const waiters = this.#waiters.get(caller) ?? new Set();
      this.#waiters.set(caller, waiters);
      // Leaves the set as it is answered: a result ending in the same tick finds no wait already answered.
      const waiter: Waiter = {
        matches,
        resolve: (ended) => {
          if (!waiters.delete(waiter)) return;
          if (waiters.size === 0 && this.#waiters.get(caller) === waiters) this.#waiters.delete(caller);
          resolve(ended);
        },
      };
      waiters.add(waiter);
      const registered =
        waitId === undefined ? undefined : this.cancels.register(caller, waitId, () => waiter.resolve(undefined));
      if (registered?.cancelled === true || this.#closing) waiter.resolve(undefined);
      try {
        const ended = await promise;
        if (ended === undefined) return { text: "Wait interrupted.", results: [], interrupted: true };
        return answer(ended, "");
      } finally {
        registered?.forget();
      }
    }
    const ended = ids === undefined ? [] : mine.filter((child) => child.status !== null);
    if (ended.length > 0) return answer(ended, "\n\n(This result was already delivered.)");
    return { text: "Nothing to wait for: none of your subagents runs.", results: [] };
  }

  #load(): Map<string, StoredChild> {
    const rows = this.k.store.db
      .query<StoredChild, []>(
        `SELECT thread_id AS threadId, parent_id AS parentId, tool_call_id AS toolCallId, key, agent, task,
           started_at AS startedAt, status, result, delivered, user_messaged AS userMessaged, budget, effort,
           root_id AS rootId
         FROM subagents ORDER BY started_at, rowid`,
      )
      .all();
    const unbound = this.k.threads.unboundIds();
    const pending = new Map<string, StoredChild>();
    for (const row of rows) {
      if (this.k.threads.get(row.threadId) !== undefined || unbound.has(row.threadId)) pending.set(row.threadId, row);
      else this.k.store.db.query("DELETE FROM subagents WHERE thread_id = ?").run(row.threadId);
    }
    return pending;
  }

  #restore(thread: ThreadRuntime, row: StoredChild): Child {
    return {
      threadId: row.threadId,
      parentId: row.parentId,
      rootId: row.rootId ?? rootOf(this.k, thread).id,
      toolCallId: row.toolCallId,
      key: row.key,
      agent: JSON.parse(row.agent) as ChildAgent,
      task: row.task,
      startedAt: row.startedAt,
      status: row.status,
      result: row.result === null ? null : (JSON.parse(row.result) as JsonObject),
      delivered: row.delivered !== 0,
      userMessaged: row.userMessaged !== 0,
      begun: row.status !== null,
      promptId: undefined,
      toolCount: 0,
      currentToolIntent: undefined,
      lastIntent: undefined,
      budget: row.budget ?? undefined,
      effort: row.effort ?? undefined,
      requests: undefined,
      noticed: false,
    };
  }

  /**
   * The children the last run left unfinished, once interrupted turns were resumed: one whose host runs is followed as
   * any (it may be done already); any other is ended `aborted`.
   */
  #recover(unfinished: readonly Child[]): void {
    if (this.#closing) return;
    for (const child of unfinished) {
      const thread = this.k.threads.get(child.threadId);
      if (child.status !== null || thread === undefined) continue;
      if (thread.hostState === "running" || thread.hostState === "starting") {
        child.begun = true;
        this.#check(child, thread);
      } else this.#end(child, thread, "aborted", "interrupted by a daemon restart and not resumed");
    }
  }

  /** An event of any thread: as a parent its deliveries may go on, as a child it may have progressed or ended. */
  #heard(thread: ThreadRuntime, event: ThreadEvent): void {
    if (this.#closing) return;
    const settledNow = event.kind === "pi" && event.event.type === "agent_settled";
    const gone = event.kind === "process" && (event.state.state === "stopped" || event.state.state === "failed");
    if (settledNow || gone) this.#sending.delete(thread.id);
    // A host that went away takes its waiting `task_wait` calls with it.
    if (gone) for (const waiter of this.#waiters.get(thread.id) ?? []) waiter.resolve(undefined);
    if (settledNow || (event.kind === "process" && event.state.state === "running")) this.#flush(thread);
    const child = this.children.get(thread.id);
    if (child === undefined || child.status !== null) return;
    const pi = event.kind === "pi" ? event.event : undefined;
    if (pi?.type === "tool_execution_start" && pi.parentToolCallId === undefined) {
      child.toolCount++;
      child.currentToolIntent = toolIntent(pi.toolName, pi.args);
      this.#updateCard(child.parentId, child.toolCallId);
    } else if (pi?.type === "tool_execution_end" && pi.parentToolCallId === undefined) {
      child.lastIntent = child.currentToolIntent ?? child.lastIntent;
      child.currentToolIntent = undefined;
      this.#updateCard(child.parentId, child.toolCallId);
    } else if (pi?.type === "message_end" && pi.message.role === "assistant") {
      this.#spent(child, thread, pi.message.stopReason === "toolUse");
      if (child.status !== null) return;
    }
    this.#check(child, thread);
  }

  /**
   * `child` made one more model request, its run going on after it when `more`: past its budget's notice share it is
   * told once to wrap up; at its stop share it is stopped (AGT-467).
   */
  #spent(child: Child, thread: ThreadRuntime, more: boolean): void {
    child.requests =
      child.requests === undefined
        ? thread.state.transcript.filter((entry) => entry.message.role === "assistant").length
        : child.requests + 1;
    const budget = child.budget;
    // A reply that ends the run is its result, whatever it cost.
    if (budget === undefined || !more) return;
    const knobs = thread.workspace.settings().agents?.subagents;
    const stopAt = Math.ceil((budget * (knobs?.budgetStopPercent ?? DEFAULT_BUDGET_STOP_PERCENT)) / 100);
    const noticeAt = Math.ceil((budget * (knobs?.budgetNoticePercent ?? DEFAULT_BUDGET_NOTICE_PERCENT)) / 100);
    if (child.requests >= stopAt) {
      const why = `stopped after ${child.requests} model requests: its budget was ${budget}`;
      this.#end(child, thread, "aborted", why);
      thread.call(SessionOps.abort, null, LONG_CALL_DEADLINE_MS).catch((error: unknown) => {
        this.k.log(`thread ${thread.id}: cannot abort the run past its budget: ${String(error)}`);
      });
    } else if (!child.noticed && child.requests >= noticeAt) {
      child.noticed = true;
      const text =
        `You have made ${child.requests} model requests; your budget is ${budget}. Wrap up now: finish in as few ` +
        "steps as you can and give your final answer.";
      thread.prompt({ text, behavior: "steer" }).catch((error: unknown) => {
        this.k.log(`thread ${thread.id}: cannot tell it to wrap up: ${String(error)}`);
      });
    }
  }

  /** Ends `child` once its task's run is done with nothing left on its way, or its host failed. */
  #check(child: Child, thread: ThreadRuntime): void {
    if (child.status !== null || !child.begun || this.#closing) return;
    const state = thread.state;
    if (state.process.state === "failed") {
      this.#end(child, thread, "failed", state.process.message);
      return;
    }
    if (state.process.state !== "running") return;
    if (child.promptId !== undefined && this.#settled.prompt(thread, child.promptId) === "running") return;
    if (!state.settled || this.#settled.inFlight(thread) || thread.needsAttention) return;
    if (this.#sending.has(thread.id) || runningChildren(this.k, thread.id).length > 0) return;
    if (this.#pending(thread.id).length > 0) return;
    const jobs = agentJobsOf(this.k);
    if (jobs !== undefined && (jobs.running(thread.id).length > 0 || jobs.unread(thread.id) > 0)) return;
    const [status, error] = outcome(state);
    this.#end(child, thread, status, error);
  }

  /** `child` ended: its result is recorded now, then its card, its parent and its archive hear it. */
  #end(child: Child, thread: ThreadRuntime, status: EndStatus, error: string | undefined): void {
    const endedAt = Date.now();
    child.status = status;
    child.currentToolIntent = undefined;
    child.result = resultRecord(child, thread.state, endedAt, error);
    this.k.store.db
      .query("UPDATE subagents SET status = ?, ended_at = ?, result = ? WHERE thread_id = ?")
      .run(status, endedAt, JSON.stringify(child.result), child.threadId);
    // After the event that ended it, not inside it: archiving stops its host.
    queueMicrotask(() => {
      this.#updateCard(child.parentId, child.toolCallId);
      this.#deliver(child);
      this.#archive(child);
      const parent = this.k.threads.get(child.parentId);
      const own = parent === undefined ? undefined : this.children.get(parent.id);
      // A parent that is itself a child may be done now that this one ended.
      if (parent !== undefined && own !== undefined) this.#check(own, parent);
    });
  }

  /** Gives `child`'s result to a `task_wait` waiting for it, else on its way as a message. */
  #deliver(child: Child): void {
    const parent = this.k.threads.get(child.parentId);
    if (parent === undefined) return;
    for (const waiter of this.#waiters.get(parent.id) ?? []) {
      if (!waiter.matches(child)) continue;
      this.#delivered([child]);
      waiter.resolve([child]);
      return;
    }
    this.#flush(parent);
  }

  /**
   * Sends `parent` the results of its children not read yet as one message that starts a turn, unless it is archived,
   * its run streams, or the turn of an earlier delivery has not settled.
   */
  #flush(parent: ThreadRuntime): void {
    if (this.#closing || parent.row.archivedAt !== null || this.#sending.has(parent.id)) return;
    // An interrupted parent stays as the user left it: its results wait for its turn to go on.
    if (parent.row.interruptedAt !== null) return;
    if (parent.hostState === "running" && !parent.state.settled) return;
    const pending = this.#pending(parent.id);
    if (pending.length === 0) return;
    this.#delivered(pending);
    this.#sending.add(parent.id);
    const records = pending.flatMap((child) => (child.result === null ? [] : [child.result]));
    const delivery: Delivery = {
      text: pending.map(resultText).join("\n\n"),
      details: records.length === 1 && records[0] !== undefined ? records[0] : { results: records },
    };
    parent.call(SubagentHostMethods.deliver, delivery).catch((error: unknown) => {
      this.k.log(`thread ${parent.id}: cannot deliver its subagents' results: ${String(error)}`);
      this.#sending.delete(parent.id);
      this.#delivered(pending, false);
    });
  }

  /** The ended children of `parentId` whose result it has not read. */
  #pending(parentId: string): Child[] {
    return [...this.children.values()].filter(
      (child) => child.parentId === parentId && child.status !== null && !child.delivered,
    );
  }

  #delivered(children: readonly Child[], delivered = true): void {
    const update = this.k.store.db.query("UPDATE subagents SET delivered = ? WHERE thread_id = ?");
    for (const child of children) {
      child.delivered = delivered;
      update.run(delivered ? 1 : 0, child.threadId);
    }
  }

  /** Archives an ended child (AGT-425): a read-only one always, an interactive one the user never took over. */
  #archive(child: Child): void {
    const thread = this.k.threads.get(child.threadId);
    if (thread === undefined || thread.row.archivedAt !== null) return;
    if (!thread.row.readOnly && child.userMessaged) return;
    this.k.threads.stop(thread.id, false);
    this.k.threads.update(thread.id, { archivedAt: Date.now() });
  }

  /** The children of `parentId`'s `task` call `toolCallId`, in their order. */
  #members(parentId: string, toolCallId: string): Child[] {
    return [...this.children.values()].filter(
      (child) => child.parentId === parentId && child.toolCallId === toolCallId,
    );
  }

  /** Updates the card of the `task` call, while the parent's topic shows that call (PRT-391). */
  #updateCard(parentId: string, toolCallId: string): void {
    const parent = this.k.threads.get(parentId);
    if (parent === undefined || !parent.state.tools.some((run) => run.tool_call_id === toolCallId)) return;
    const members = this.#members(parentId, toolCallId);
    parent.push({
      kind: "pi",
      event: {
        type: "tool_execution_update",
        toolCallId,
        toolName: "task",
        partialResult: {
          content: [
            {
              type: "text",
              text: members
                .map((child) => `- \`${child.threadId}\` ${child.key}: ${child.status ?? "running"}`)
                .join("\n"),
            },
          ],
          details: cardDetails(members),
        },
      },
    });
  }
}

/** The topmost parent of `thread` (itself without one): its `local://` folder is the tree's. */
function rootOf(k: KernelContext, thread: ThreadRuntime): ThreadRuntime {
  let root = thread;
  for (let parent = k.threads.get(root.row.parentThreadId ?? ""); parent !== undefined; ) {
    root = parent;
    parent = k.threads.get(root.row.parentThreadId ?? "");
  }
  return root;
}

/** How a child's run ended, by its last assistant message. */
function outcome(state: ThreadState): [EndStatus, string | undefined] {
  const last = state.transcript.findLast((entry) => entry.message.role === "assistant")?.message;
  if (last?.stopReason === "error") {
    return ["failed", typeof last.errorMessage === "string" ? last.errorMessage : "the model failed"];
  }
  if (last?.stopReason === "aborted") return ["aborted", undefined];
  return ["completed", undefined];
}

/** What the child's model calls cost and used, from its transcript. */
export function usage(state: ThreadState): { totalTokens: number; cost: number } {
  let totalTokens = 0;
  let cost = 0;
  for (const { message } of state.transcript) {
    if (message.role !== "assistant" || !isObject(message.usage)) continue;
    const tokens = message.usage.totalTokens;
    if (typeof tokens === "number") totalTokens += tokens;
    const spent = message.usage.cost;
    if (isObject(spent) && typeof spent.total === "number") cost += spent.total;
  }
  return { totalTokens, cost };
}

/** The result record of an ended child, as its card, `task_wait` and the delivered message carry it (AGT-389). */
function resultRecord(child: Child, state: ThreadState, endedAt: number, error: string | undefined): JsonObject {
  const status = child.status ?? "failed";
  const used = usage(state);
  return {
    id: child.key,
    threadId: child.threadId,
    // Where its card shows it, also for a card rebuilt from the transcript after a restart (AGT-389).
    parentToolCallId: child.toolCallId,
    key: child.key,
    agent: child.agent.name,
    status,
    exitCode: status === "completed" ? 0 : 1,
    aborted: status === "aborted",
    output: lastAssistantText(state),
    durationMs: endedAt - child.startedAt,
    usage: { totalTokens: used.totalTokens, cost: { total: used.cost } },
    ...(error === undefined ? {} : { error }),
    ...(child.lastIntent === undefined ? {} : { lastIntent: child.lastIntent }),
  };
}

/** What the parent reads of an ended child. */
function resultText(child: Child): string {
  const record = child.result ?? {};
  const head = `Subagent \`${child.key}\` (thread ${child.threadId}, ${child.agent.name})`;
  const seconds = ((typeof record.durationMs === "number" ? record.durationMs : 0) / 1000).toFixed(1);
  const output = typeof record.output === "string" && record.output !== "" ? record.output : "(no output)";
  switch (child.status) {
    case "completed":
      return `${head} completed in ${seconds}s:\n\n${output}`;
    case "aborted": {
      const why = typeof record.error === "string" ? ` (${record.error})` : "";
      return `${head} was stopped after ${seconds}s${why}. Its output so far:\n\n${output}`;
    }
    default:
      return `${head} failed after ${seconds}s: ${String(record.error ?? "unknown error")}\n\nIts output so far:\n\n${output}`;
  }
}

/** The answer of `subagents.wait` with the results of `children`, each text followed by `note`. */
function answer(children: readonly Child[], note: string): WaitAnswer {
  return {
    text: children.map((child) => `${resultText(child)}${note}`).join("\n\n"),
    results: children.flatMap((child) => (child.result === null ? [] : [child.result])),
  };
}

/** A tool call as an activity line: its name and its first string argument, cut (also `thread://` reads' `[tool]`). */
export function toolIntent(toolName: string, args: unknown): string {
  const values = isObject(args) ? Object.values(args) : [];
  const first = values.find((value): value is string => typeof value === "string" && value.trim() !== "");
  if (first === undefined) return toolName;
  const line = first.trim().split("\n")[0] ?? "";
  return `${toolName} ${line.length > INTENT_CHARS ? `${line.slice(0, INTENT_CHARS - 1)}…` : line}`;
}

/** The `details` of a `task` call (PRT-391): its children's progress and results, and their aggregate state. */
function cardDetails(members: readonly Child[]): JsonObject {
  const results = members.flatMap((child) => (child.result === null ? [] : [child.result]));
  const state = members.some((child) => child.status === null)
    ? "running"
    : members.some((child) => child.status === "failed")
      ? "failed"
      : members.every((child) => child.status === "aborted")
        ? "cancelled"
        : "completed";
  const cost = results.reduce((sum, record) => {
    const spent = isObject(record.usage) && isObject(record.usage.cost) ? record.usage.cost.total : 0;
    return sum + (typeof spent === "number" ? spent : 0);
  }, 0);
  return {
    progress: members.map((child) => ({
      id: child.key,
      threadId: child.threadId,
      agent: child.agent.name,
      status: child.status ?? "running",
      task: child.task,
      toolCount: child.toolCount,
      ...(child.currentToolIntent === undefined ? {} : { currentToolIntent: child.currentToolIntent }),
      ...(child.lastIntent === undefined ? {} : { lastIntent: child.lastIntent }),
      ...(child.budget === undefined ? {} : { budget: child.budget, requests: child.requests ?? 0 }),
      ...(child.effort === undefined ? {} : { effort: child.effort }),
    })),
    results,
    async: { state, jobId: members[0]?.toolCallId ?? "", type: "task" },
    usage: { cost: { total: cost } },
  };
}
