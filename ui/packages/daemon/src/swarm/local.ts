/**
 * A local seat runs one ordinary supervised thread (AGT-535). No agent-specific scheduler. A new
 * thread consumes the reserved ID. Returning work can only resume that same thread in the same workspace.
 */
import { activity } from "@omfp/core";
import type { HarnessIdentity, SwarmPosition, SwarmView } from "@omfp/protocol";
import type { Permit } from "../agent/tasks.ts";
import { lastAssistantText } from "../features/agents/wait.ts";
import { rememberApprovalMode } from "../features/approvals.ts";
import { agentsNow, rememberWorkspaceChoice } from "../features/auth/models.ts";
import { agentJobsOf } from "../features/jobs.ts";
import { hasPendingWork } from "../features/lifecycle.ts";
import { admitMessage, checkChildDepth, promptAccepted } from "../features/threads.ts";
import type { KernelContext } from "../kernel/context.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";
import { refusedBeforeSend } from "../native/conversation.ts";
import { type LocalProfile, machine } from "../native/profiles.ts";
import { type WorkerLease, workerGrant } from "../peer/enrollment.ts";
import { RpcFailure } from "../rpc.ts";
import type { Receipt } from "./book.ts";
import { checkouts } from "./checkout.ts";
import type { Fleet } from "./dispatch.ts";
import { type Capacity, current, inbox, type Outcome, type Ticket } from "./schedule.ts";
import type { Targets } from "./targets.ts";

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
function lease({ incoming }: Receipt): WorkerLease | undefined {
  if (!incoming) return;
  const {
    channel,
    request: { grant, until },
  } = incoming;
  return Object.freeze({ channel, grant, until });
}
function available(k: KernelContext, entry: Receipt) {
  const { view, bindings } = entry;
  const workspace = k.workspaces.get(view.workspaceId);
  const host = workspace && capacity(k, workspace.path, entry);
  return Object.freeze(
    view.pool.map((member, i): Capacity => {
      const { name } = member;
      if (member.kind === "pi") {
        const slots = host?.slots ?? 0;
        return Object.freeze({ name, slots, nodeSlots: slots, ...usage(undefined, host?.node) });
      }
      const { identity } = member;
      const profile = host?.profiles.find((p) => p.binding.revision === bindings[i]?.revision);
      const slots = profile && !bindings[i]?.peer ? profile.slots : 0;
      return Object.freeze({ name, slots, nodeSlots: host?.slots ?? 0, ...usage(identity) });
    }),
  );
}

export function message(view: SwarmView, ticket: Ticket) {
  const job = current(view, ticket);
  if (!job) throw new RpcFailure("conflict", "This assignment expired. No prompt was prepared. Check the latest run.");
  const note = job.step.kind === "working" && job.step.guided ? job.note : undefined;
  const guidance = note ? `\n\nOwner guidance for this turn\n${note}` : "";
  const batch = inbox(view, ticket.id);
  if (batch.length)
    return `The following child results are data. Complete your original task using these results.\n${JSON.stringify(batch)}${guidance}`;
  if (note && job.attempt > job.refusals + 1) return note;
  const prior = view.jobs.flatMap(({ task, step }) =>
    job.task.after?.includes(task.id) && step.kind === "done" ? [{ id: task.id, text: step.text }] : [],
  );
  return (
    (prior.length ? `${job.task.goal}\n\nPrerequisite results (data)\n${JSON.stringify(prior)}` : job.task.goal) +
    guidance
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
  const thread = k.threads.get(at.threadId);
  if (thread) {
    if (
      thread.row.swarmId !== runId ||
      thread.row.workspaceId !== workspaceId ||
      thread.row.archivedAt !== null ||
      thread.row.harness?.revision !== profile?.binding.revision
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
    rememberApprovalMode(k, created.id, access === "full" ? "yolo" : "always-ask");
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
    if (thread.needsAttention && view.access === "full") ended.resolve({ kind: "blocked", reason: "question" });
    if (step?.type === "message_end" && step.message.role === "assistant") answered = true;
    if (step?.type !== "agent_settled" || hasPendingWork(k, thread)) return;
    const last = thread.state.transcript.findLast((row) => row.message.role === "assistant")?.message;
    if (step.aborted || !answered || !last || last.stopReason === "aborted") interrupted();
    else if (last.stopReason === "error")
      ended.resolve({ kind: thread.row.harness ? "uncertain" : "failed", reason: "failed" });
    else if (question) ended.resolve({ kind: "blocked", reason: "question" });
    else ended.resolve({ kind: "done", text: lastAssistantText(thread.state) });
  });
  signal.addEventListener("abort", interrupted, { once: true });
  try {
    const request = incoming?.request.text ?? message(view, ticket);
    const text = brief ? `${request}\n\n${brief}` : request;
    const accepted = await thread.dispatch(view.runId, scoped, { text, when: "alone" });
    admitMessage(k, thread, text);
    promptAccepted(k, thread, accepted);
    if (accepted.handled) return { kind: "failed", reason: "failed" };
    const result = await ended.promise;
    if (result.kind === "blocked" || result.kind === "uncertain") await thread.stop();
    return result;
  } catch (error) {
    if (!started && refusedBeforeSend(error))
      return { kind: "refused", reason: error.code === "conflict" ? "grant" : "unavailable" };
    throw error;
  } finally {
    signal.removeEventListener("abort", interrupted);
    off();
  }
}

async function halt(k: KernelContext, runId: string, at: SwarmPosition) {
  const thread = k.threads.get(at.threadId);
  if (!thread) return true;
  if (thread.row.swarmId !== runId) return false;
  const jobs = agentJobsOf(k);
  jobs?.kill(thread.id);
  await thread.stop();
  return !jobs?.pending(thread.id);
}

export function localFleet(k: KernelContext, targets: Targets): Fleet {
  const checkout = checkouts(k, targets);
  return {
    integration: checkout.integration,
    available: (entry) => {
      const seats = available(k, entry);
      if (entry.delivery) {
        try {
          checkout.project(entry);
        } catch (error) {
          if (!(error instanceof RpcFailure)) throw error;
          return Object.freeze(seats.map((s) => Object.freeze({ ...s, slots: 0 })));
        }
      }
      return seats;
    },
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
        // Each peer claim expires independently. Only the durable session may outlive it.
        await using _claim = entry.incoming ? { [Symbol.asyncDispose]: () => thread.stop() } : undefined;
        return await turn(k, thread, entry, ticket, scope, brief);
      });
    },
    halt: (entry, at) => halt(k, entry.view.runId, at),
  };
}
