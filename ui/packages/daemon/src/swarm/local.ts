/**
 * A local seat runs one ordinary supervised thread (AGT-535). No agent-specific scheduler. A new
 * thread consumes the reserved ID. Returning work can only resume that same thread in the same workspace.
 */
import { activity } from "@omfp/core";
import type { HarnessIdentity, SwarmPosition } from "@omfp/protocol";
import type { Permit } from "../agent/tasks.ts";
import { lastAssistantText } from "../features/agents/wait.ts";
import { grantedMode, rememberApprovalMode } from "../features/approvals.ts";
import { agentsNow, rememberWorkspaceChoice } from "../features/auth/models.ts";
import { agentJobsOf } from "../features/jobs.ts";
import { hasPendingWork } from "../features/lifecycle.ts";
import { admitMessage, checkChildDepth, promptAccepted } from "../features/threads.ts";
import type { KernelContext } from "../kernel/context.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";
import { type LocalProfile, machine } from "../native/profiles.ts";
import { workerGrant } from "../peer/enrollment.ts";
import { refusal } from "../refusal.ts";
import { RpcFailure } from "../rpc.ts";
import { lease, type Receipt } from "./book.ts";
import type { Checkouts } from "./checkout.ts";
import type { Fleet } from "./dispatch.ts";
import { message } from "./message.ts";
import { type Capacity, current, type Outcome, type Ticket } from "./schedule.ts";

function usage(identity: HarnessIdentity | undefined, node = "local") {
  return Object.freeze(
    identity ? { node: identity.node, account: `${identity.kind}:${identity.account}` } : { node, account: "pi" },
  );
}

function capacity(k: KernelContext, cwd: string, entry?: Receipt) {
  try {
    const worker = entry && lease(entry);
    const revision = entry?.bindings[0]?.revision;
    if (worker && (!revision || !workerGrant(k.paths.configDir, cwd, revision, worker))) return;
    return machine(k.paths.configDir, cwd);
  } catch (error) {
    if (!(error instanceof RpcFailure)) throw error;
    return undefined;
  }
}
function available(k: KernelContext, entry: Receipt) {
  const { view, bindings } = entry;
  const workspace = k.workspaces.get(view.workspaceId);
  const host = workspace && capacity(k, workspace.path, entry);
  return Object.freeze(
    view.pool.map((member, i): Capacity => {
      const { name } = member;
      if (member.kind === "pi") {
        const slots = k.options.pi === false ? 0 : (host?.slots ?? 0);
        return Object.freeze({ name, slots, nodeSlots: slots, ...usage(undefined, host?.node) });
      }
      const { identity } = member;
      const profile = host?.profiles.find((p) => p.binding.revision === bindings[i]?.revision);
      const slots = profile && !bindings[i]?.peer ? profile.slots : 0;
      return Object.freeze({ name, slots, nodeSlots: host?.slots ?? 0, ...usage(identity) });
    }),
  );
}

function acquire(k: KernelContext, entry: Receipt, ticket: Ticket): ThreadRuntime | undefined {
  const { runId, workspaceId, access, jobs, pool } = entry.view;
  const { at } = ticket;
  const job = current(entry.view, ticket);
  const seat = pool.find((m) => m.name === at.member);
  if (!job || !seat) return;
  const workspace = k.workspaces.get(workspaceId);
  if (!workspace) return;
  let profile: LocalProfile | undefined;
  if (seat.kind === "native") {
    const pin = entry.bindings.find((p) => p.name === seat.name);
    if (!pin || pin.peer) return;
    profile = machine(k.paths.configDir, workspace.path).profiles.find((p) => p.binding.revision === pin.revision);
    if (!profile || profile.binding.identity.access !== access || profile.binding.identity.id !== seat.identity.id)
      return;
  }
  const mode = access === "full" ? "yolo" : "always-ask";
  const thread = k.threads.get(at.threadId);
  if (thread) {
    if (
      thread.row.swarmId !== runId ||
      thread.row.workspaceId !== workspaceId ||
      thread.row.archivedAt !== null ||
      thread.row.harness?.revision !== profile?.binding.revision ||
      grantedMode(k, thread) !== mode
    )
      return;
    return thread;
  }
  // An absent returning session is never recreated from the user's latest login.
  if (job.attempt > 1 && job.attempt > job.refusals + 1) return;
  const position = jobs.find((j) => j.task.id === job.task.parent)?.step.at;
  const remoteParent = position && entry.bindings.some((b) => b.name === position.member && b.peer);
  const parent = position && !remoteParent ? k.threads.get(position.threadId) : undefined;
  if (job.task.parent && !parent && !remoteParent) return;
  if (parent && parent.row.swarmId !== runId) return;
  if (parent) checkChildDepth(parent);
  const created = k.threads.create({
    workspaceId,
    title: job.task.id,
    client: "swarm",
    reservation: { runId, threadId: at.threadId },
    ...(profile && { harness: profile.binding }),
    ...(parent && {
      createdBy: { kind: "thread", threadId: parent.id },
      parent: { threadId: parent.id, readOnly: true },
    }),
  });
  if (!profile) {
    rememberApprovalMode(k, created.id, mode);
    rememberWorkspaceChoice(k, created.id, agentsNow(k, workspaceId));
  }
  return created;
}

async function turn(
  k: KernelContext,
  thread: ThreadRuntime,
  entry: Receipt,
  ticket: Ticket,
  permit: Permit,
  brief: string,
): Promise<Outcome> {
  const { view, incoming } = entry;
  const worker = lease(entry);
  const { signal } = permit;
  const ended = Promise.withResolvers<Outcome>();
  const interrupted = () => ended.resolve({ kind: "uncertain", reason: "interrupted" });
  let question = false;
  const scoped = Object.freeze({
    ...permit,
    ...(worker && { worker }),
    current: () => !question && permit.current(),
    requireInput: () => {
      question = true;
    },
  });
  let started = false;
  let answered = false;
  const off = k.threads.onThreadEvent(thread.id, (event) => {
    if (event.kind === "process" && (event.state.state === "failed" || event.state.state === "stopped")) interrupted();
    const step = activity(event);
    if (step?.type === "agent_start") {
      started = true;
      answered = false;
    }
    if (!started) return;
    if (thread.needsAttention && view.access === "full") {
      question = true;
      ended.resolve({ kind: "blocked", reason: "question" });
    }
    if (step?.type === "message_end" && step.message.role === "assistant") answered = true;
    if (step?.type !== "agent_settled" || (!question && hasPendingWork(k, thread))) return;
    const last = thread.state.transcript.findLast((row) => row.message.role === "assistant")?.message;
    if (step.aborted || !answered || !last || last.stopReason === "aborted" || last.stopReason === "toolUse")
      interrupted();
    else if (last.stopReason === "error")
      ended.resolve({ kind: thread.row.harness ? "uncertain" : "failed", reason: "failed" });
    else if (question) ended.resolve({ kind: "blocked", reason: "question" });
    else ended.resolve({ kind: "done", text: lastAssistantText(thread.state) });
  });
  let outcome: Outcome;
  signal.addEventListener("abort", interrupted, { once: true });
  try {
    const request = incoming?.request.text ?? message(view, ticket);
    const text = brief ? `${request}\n\n${brief}` : request;
    const accepted = await thread.dispatch(view.runId, scoped, { text, when: "alone" });
    admitMessage(k, thread, text);
    promptAccepted(k, thread, accepted);
    outcome = accepted.handled ? { kind: "failed", reason: "failed" } : await ended.promise;
  } catch (error) {
    const reason = !started && refusal(error);
    if (reason) {
      return { kind: "refused", reason: reason === "conflict" || reason === "unauthorized" ? "grant" : "unavailable" };
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", interrupted);
    off();
    // Only the saved session may outlive this claim. Drain before yielding its slot.
    // A failed host is already gone and keeps its restart history (DMN-1786).
    if (thread.hostState !== "failed") await thread.stop();
  }
  // An unattended question withdraws the turn's authority. Jobs cannot wake it or escape into the next slot.
  if (question && !(await cancelJobs(k, thread.id))) return { kind: "uncertain", reason: "interrupted" };
  return outcome;
}

async function cancelJobs(k: KernelContext, threadId: string) {
  const jobs = agentJobsOf(k);
  return !jobs || ((await jobs.kill(threadId)) && !jobs.pending(threadId));
}

async function halt(k: KernelContext, runId: string, at: SwarmPosition) {
  const thread = k.threads.get(at.threadId);
  if (!thread) return true;
  if (thread.row.swarmId !== runId) return false;
  // Retire the recipient first. A cancellation notice must not start another turn.
  await thread.stop();
  return cancelJobs(k, thread.id);
}

export function localFleet(k: KernelContext, checkout: Checkouts): Fleet {
  return {
    integration: checkout.integration,
    available: (entry) => available(k, entry),
    otherUsage: () => {
      const active = k.threads.list().filter((t) => !t.row.swarmId && hasPendingWork(k, t));
      const pi = active.find((t) => !t.row.harness);
      const node = pi ? capacity(k, pi.workspace.path)?.node : undefined;
      return Object.freeze(active.map((t) => usage(t.row.harness?.identity, node)));
    },
    async run(entry, ticket, permit, observe) {
      if (observe) return { kind: "uncertain", reason: "interrupted" };
      const workspace = k.workspaces.get(entry.view.workspaceId);
      await workspace?.started();
      if (!permit.current()) return { kind: "refused", reason: "grant" };
      return checkout.run(entry, ticket, permit, async (scope, brief) => {
        const thread = acquire(k, entry, ticket);
        if (!thread) return { kind: "refused", reason: "unavailable" };
        return turn(k, thread, entry, ticket, scope, brief);
      });
    },
    halt: (entry, at) => halt(k, entry.view.runId, at),
  };
}
