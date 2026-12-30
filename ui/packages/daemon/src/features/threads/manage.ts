/**
 * The methods managing threads as a whole: `threads.list`, `threads.update` (title, approval mode), `threads.archive`
 * / `threads.unarchive` (an archived thread stops, keeps its place and shows `archivedAt`; archived longer than
 * `daemon.deleteArchivedAfter` it is deleted, DMN-1061), `threads.delete` (its sessions go too; both take its finished
 * children along, AGT-424),
 * `threads.reorder` (within its workspace, DMN-282, or into another one while its agent is idle, DMN-1069: its host
 * stops and starts there next time; places are 0, 1, … in every workspace) and `threads.fork` (DMN-1072). An agent
 * archiving or deleting its own thread is answered first: its host ends once its turn settled (DMN-1078).
 */

import { mkdirSync, renameSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ApprovalMode, Empty, ThreadList, ThreadSummary } from "@omfp/protocol";
import type { CallContext, KernelContext } from "../../kernel/context.ts";
import { Params, ProtocolError } from "../../kernel/errors.ts";
import type { ThreadRuntime } from "../../kernel/threads.ts";
import { RpcFailure } from "../../rpc.ts";
import { open, readRun } from "../../swarm/book.ts";
import { approvalMode, isApprovalMode, rememberApprovalMode } from "../approvals.ts";
import { copyStoredChoice } from "../auth/models.ts";
import { agentJobsOf } from "../jobs.ts";
import { hasPendingWork } from "../lifecycle.ts";
import { messageEntry, newestSessionFile } from "../search.ts";
import { deleteArchivedAfterMs } from "../settings.ts";
import { localRootOf, runningChildren, sharesLocal } from "../subagents.ts";
import { writeFork } from "./fork.ts";
import { forgetTags, installTags } from "./tags.ts";

/** How often archived threads are checked for deletion. */
const CLEANUP_EVERY_MS = 60 * 60_000;

export function installManagement(k: KernelContext): void {
  installTags(k);
  k.methods.define("threads.list", (raw): ThreadList => {
    const params = new Params("threads.list", raw);
    const archived = params.optionalBoolean("includeArchived") ?? false;
    const workspaceId = params.optionalString("workspaceId");
    const threads = k.index.state.threads.filter(
      (thread) =>
        (archived || thread.archivedAt === undefined || thread.archivedAt === null) &&
        (workspaceId === undefined || thread.workspaceId === workspaceId),
    );
    return { threads };
  });
  k.methods.define("threads.update", (raw, call): ThreadSummary => {
    const params = new Params("threads.update", raw);
    const thread = k.threads.require(params.string("threadId"));
    const title = params.optionalString("title");
    const mode = optionalApprovalMode(params, call);
    if (mode !== undefined && thread.row.swarmId)
      throw new RpcFailure(
        "conflict",
        "A swarm sets this thread's permissions. Nothing changed. Check the run's access.",
      );
    if (mode !== undefined && thread.row.harness)
      throw new RpcFailure(
        "unsupported",
        "This native thread uses its profile's access. Nothing changed. Choose another profile for a new thread.",
      );
    if (title !== undefined) k.threads.update(thread.id, { title: title.trim(), titleSource: "set" });
    if (mode !== undefined) rememberApprovalMode(k, thread.id, mode);
    return thread.summary();
  });
  k.methods.define("threads.archive", (raw, call): Empty => {
    const params = new Params("threads.archive", raw);
    const thread = k.threads.require(params.string("threadId"));
    const caller = callingThread(call);
    closeRuns(k, thread, params, false, caller);
    archive(k, thread, caller);
    return {};
  });
  k.methods.define("threads.unarchive", (raw): Empty => {
    const thread = k.threads.require(new Params("threads.unarchive", raw).string("threadId"));
    if (thread.row.archivedAt !== null) k.threads.update(thread.id, { archivedAt: null });
    return {};
  });
  k.methods.define("threads.delete", async (raw, call): Promise<Empty> => {
    const params = new Params("threads.delete", raw);
    const thread = k.threads.require(params.string("threadId"));
    const caller = callingThread(call);
    closeRuns(k, thread, params, true, caller);
    if (thread.id !== caller) {
      await deleteThread(k, thread);
      return {};
    }
    // The agent deletes its own thread: once its turn settled, so this call's answer reaches it (DMN-1078).
    void thread
      .settledTurn()
      .then(() => (k.threads.get(thread.id) === thread ? deleteThread(k, thread) : undefined))
      .catch((error: unknown) => k.log(`cannot delete thread ${thread.id}: ${String(error)}`));
    return {};
  });
  k.methods.define("threads.reorder", (raw): Empty => {
    const params = new Params("threads.reorder", raw);
    reorder(k, params.string("threadId"), params.optionalString("workspaceId"), params.optionalString("beforeId"));
    return {};
  });
  if (k.options.pi !== false) k.methods.define("threads.fork", (raw, call) => fork(k, raw, call));

  const cleanup = () => {
    deleteExpired(k, Date.now()).catch((error: unknown) => k.log(`cannot delete archived threads: ${String(error)}`));
  };
  cleanup();
  const timer = setInterval(cleanup, CLEANUP_EVERY_MS);
  k.onStop(() => clearInterval(timer));
}

/** The thread whose agent makes `call`; `undefined` for any other caller. */
export function callingThread(call: CallContext): string | undefined {
  return call.principal.kind === "agent" ? call.principal.threadId : undefined;
}

/**
 * `approvalMode` of `threads.create` / `threads.update`, checked; `undefined` when absent. Only the user sets one: an
 * agent cannot loosen its own or another thread's approvals (DMN-956).
 */
export function optionalApprovalMode(params: Params, call: CallContext): ApprovalMode | undefined {
  const mode = params.optionalString("approvalMode");
  if (mode === undefined) return undefined;
  if (call.principal.kind === "agent") {
    throw new RpcFailure("unauthorized", "an agent cannot set a thread's approval mode; ask the user to change it");
  }
  if (!isApprovalMode(mode)) throw params.invalid(`unknown approval mode \`${mode}\``);
  return mode;
}

/**
 * Before `threads.archive` or `threads.delete` (DMN-1075, AGT-424): the background jobs the thread's agent
 * started and its children that still run. Without `jobs` they make the call a `conflict` listing them
 * (`details.runs`, `details.children`); `kill` kills the jobs without waiting for their end and stops the children
 * with what they started (`thread.stop` with `cascade`); `keep` leaves them running, also when the thread is deleted
 * (`removing`).
 */
function closeRuns(
  k: KernelContext,
  thread: ThreadRuntime,
  params: Params,
  removing: boolean,
  caller: string | undefined,
): void {
  if (thread.row.swarmId && open(readRun(k.store, thread.row.swarmId).view)) thread.requireIndependent();
  const jobs = params.optionalString("jobs");
  if (jobs !== undefined && jobs !== "kill" && jobs !== "keep") throw params.invalid("`jobs` must be `kill` or `keep`");
  const agent = agentJobsOf(k);
  const runs = agent?.running(thread.id) ?? [];
  const children = runningChildren(k, thread.id);
  if (runs.length === 0 && children.length === 0) return;
  if (jobs === undefined) {
    throw new ProtocolError({
      code: "conflict",
      message: 'runs the thread\'s agent started or its subagents still run: pass jobs "kill" or "keep"',
      details: { runs, children: children.map((child) => ({ threadId: child.id, title: child.row.title })) },
    });
  }
  if (jobs === "kill") {
    void agent?.kill(thread.id);
    for (const child of children) k.threads.stop(child.id, true, caller);
  } else if (removing) agent?.keep(thread.id);
}

/**
 * Archives `thread` and its children that do not run, theirs too (AGT-424). The host of `caller`, the agent asking,
 * stops once its turn settled (DMN-1078).
 */
function archive(k: KernelContext, thread: ThreadRuntime, caller: string | undefined): void {
  // Through the registry, so what the thread's agent left running (its terminals) stops with it.
  k.threads.stop(thread.id, false, caller);
  if (thread.row.archivedAt === null) k.threads.update(thread.id, { archivedAt: Date.now() });
  for (const child of finishedChildren(k, thread)) archive(k, child, caller);
}

/** The children of `thread` that do not run (AGT-424). */
function finishedChildren(k: KernelContext, thread: ThreadRuntime): ThreadRuntime[] {
  const running = runningChildren(k, thread.id);
  return k.threads.list().filter((child) => child.row.parentThreadId === thread.id && !running.includes(child));
}

/**
 * Stops and deletes `thread` with its children that do not run (AGT-424), closes the gap it leaves among its
 * workspace's threads, then removes its session files (asynchronously: a long history never blocks the kernel). Its
 * `local://` folder stays while children it kept running share it, and goes with the last of them.
 */
export async function deleteThread(k: KernelContext, thread: ThreadRuntime): Promise<void> {
  const workspaceId = thread.row.workspaceId;
  const children = finishedChildren(k, thread);
  const root = localRootOf(k, thread.id);
  k.threads.remove(thread.id);
  forgetTags(k, thread.id);
  await Promise.all(children.map((child) => deleteThread(k, child)));
  renumber(k, siblings(k, workspaceId));
  // `<data>/threads/<id>`: its session directory's parent, the thread's own folder.
  const folder = dirname(thread.sessionDir);
  if (sharesLocal(k, thread.id)) await removeAllButLocal(thread.sessionDir);
  else await rm(folder, { recursive: true, force: true });
  if (root !== undefined && k.threads.get(root) === undefined && !sharesLocal(k, root)) {
    await rm(join(dirname(folder), root), { recursive: true, force: true });
  }
}

/** Removes a deleted thread's folder but for its `local://` folder (`<sessions>/local`), which its children share. */
async function removeAllButLocal(sessionDir: string): Promise<void> {
  const folder = dirname(sessionDir);
  const entries = async (dir: string) => readdir(dir).catch((): string[] => []);
  for (const entry of await entries(folder)) {
    if (entry !== basename(sessionDir)) await rm(join(folder, entry), { recursive: true, force: true });
  }
  for (const entry of await entries(sessionDir)) {
    if (entry !== "local") await rm(join(sessionDir, entry), { recursive: true, force: true });
  }
}

/** Deletes the threads archived for longer than `daemon.deleteArchivedAfter` (DMN-1061). */
export async function deleteExpired(k: KernelContext, now: number): Promise<void> {
  const keep = await deleteArchivedAfterMs(k);
  if (keep === undefined) return;
  for (const thread of k.threads.list()) {
    const archived = thread.row.archivedAt;
    // A thread deleted meanwhile went with its parent.
    if (k.threads.get(thread.id) === undefined || archived === null || now - archived < keep) continue;
    // A thread whose agent's jobs still run waits for a later check (DMN-1061).
    if ((agentJobsOf(k)?.running(thread.id).length ?? 0) > 0) continue;
    k.log(`thread ${thread.id}: archived for longer than delete_archived_after, deleted`);
    await deleteThread(k, thread);
  }
}

/** The threads of `workspaceId` in their order. */
function siblings(k: KernelContext, workspaceId: string): ThreadRuntime[] {
  return k.threads
    .list()
    .filter((thread) => thread.row.workspaceId === workspaceId)
    .sort((a, b) => a.row.position - b.row.position);
}

/** Gives `threads` the places 0, 1, … in this order, publishing those that change. */
function renumber(k: KernelContext, threads: readonly ThreadRuntime[]): void {
  threads.forEach((thread, position) => {
    if (thread.row.position !== position) k.threads.update(thread.id, { position });
  });
}

/** Moves `threadId` just before `beforeId` (last without it), into `workspaceId` when given (DMN-282). */
function reorder(k: KernelContext, threadId: string, workspaceId?: string, beforeId?: string): void {
  if (beforeId === threadId) throw new RpcFailure("bad_request", "a thread cannot go before itself");
  const thread = k.threads.require(threadId);
  const from = thread.row.workspaceId;
  const to = workspaceId ?? from;
  if (from !== to) thread.requireIndependent();
  if (from !== to && thread.row.harness)
    throw new RpcFailure(
      "unsupported",
      "A native session is pinned to one workspace. Nothing moved. Start a new thread in the other workspace.",
    );
  k.workspaces.require(to);
  const order = siblings(k, to).filter((sibling) => sibling.id !== threadId);
  let at = order.length;
  if (beforeId !== undefined) {
    at = order.findIndex((sibling) => sibling.id === beforeId);
    if (at < 0) throw new RpcFailure("not_found", `no thread \`${beforeId}\` in workspace \`${to}\``);
  }
  order.splice(at, 0, thread);
  if (to !== from) {
    // The move stops its host: its agent must not lose a turn, a dialog, or work its host still runs for it, and a
    // subagent still running would wake it in the other folder (DMN-1069).
    // A host call in flight (a user's shell command, a compaction) would be cut too.
    if (
      hasPendingWork(k, thread) ||
      thread.state.interactions.length > 0 ||
      thread.calls > 0 ||
      runningChildren(k, thread.id).length > 0
    ) {
      throw new RpcFailure(
        "conflict",
        `thread ${threadId} is working, waiting on a dialog or an operation, or running jobs or subagents: it cannot move now`,
      );
    }
    k.threads.move(threadId, to, at);
    renumber(k, siblings(k, from));
  }
  renumber(k, order);
}

/** The title a fork starts with (DMN-1072): its source's, marked as a fork. */
export function forkTitle(source: string): string {
  const title = source.trim();
  return title === "" ? "Fork" : `${title} (fork)`;
}

/**
 * `threads.fork` (DMN-1072, DMN-303, DMN-304): a new thread in the source's workspace (at position 0, DMN-1922), whose session is a copy of
 * the source's newest session, cut after `entryId` when given; its lineage is the summary's `forkedFrom`. Fails before
 * anything is created when the source has no conversation yet or `entryId` is no message of it.
 */
async function fork(k: KernelContext, raw: unknown, call: CallContext): Promise<ThreadSummary> {
  const params = new Params("threads.fork", raw);
  const source = k.threads.require(params.string("threadId"));
  source.requireIndependent();
  if (call.principal.kind === "agent") k.threads.require(call.principal.threadId).requireIndependent();
  if (source.row.harness)
    throw new RpcFailure(
      "unsupported",
      "This native session cannot be forked. Nothing was copied. Start a new thread with selected context.",
    );
  const entryId = params.optionalString("entryId");
  const file = await newestSessionFile(source.sessionDir);
  if (file === undefined) throw new RpcFailure("bad_request", `thread ${source.id} has no conversation to fork yet`);
  let message: string | undefined;
  if (entryId !== undefined) {
    message = await messageEntry(file, entryId);
    if (message === undefined) {
      throw new RpcFailure("not_found", `no message entry \`${entryId}\` in the session of thread ${source.id}`);
    }
  }
  // The copy is made aside first, then moved into the new thread's session directory in the same turn that creates
  // it: whoever sees the fork on the index finds its whole session (its hydration is never of a half copy).
  const staging = join(k.paths.dataDir, "threads", ".forks", crypto.randomUUID());
  let copy: string;
  try {
    copy = await writeFork(file, staging, k.workspaces.require(source.row.workspaceId).path, entryId);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw new RpcFailure("internal", `cannot fork thread ${source.id}: ${String(error)}`);
  }
  const thread = k.threads.create({
    workspaceId: source.row.workspaceId,
    client: call.client,
    createdBy:
      call.principal.kind === "agent" ? { kind: "thread", threadId: call.principal.threadId } : { kind: "user" },
    forkedFrom: {
      threadId: source.id,
      title: source.row.title,
      ...(entryId === undefined ? {} : { entryId }),
      ...(message === undefined || message === "" ? {} : { message }),
    },
    // The same conversation, the same tools (AGT-504).
    ...(source.row.tools === null ? {} : { tools: source.row.tools }),
  });
  try {
    mkdirSync(thread.sessionDir, { recursive: true });
    renameSync(copy, join(thread.sessionDir, basename(copy)));
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    await deleteThread(k, thread);
    throw new RpcFailure("internal", `cannot fork thread ${source.id}: ${String(error)}`);
  }
  // A fork an agent makes has its creator's approvals, never looser ones of the source (DMN-956); a user's fork keeps
  // the source's.
  const creator = call.principal.kind === "agent" ? call.principal.threadId : source.id;
  rememberApprovalMode(k, thread.id, approvalMode(k, creator));
  copyStoredChoice(k, source.id, thread.id);
  // A placeholder: a title generated from the fork's conversation may replace it.
  k.threads.update(thread.id, { title: forkTitle(source.row.title), titleSource: "placeholder" });
  await rm(staging, { recursive: true, force: true });
  return thread.summary();
}
