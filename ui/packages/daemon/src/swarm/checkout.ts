/** DMN-1749. Dispatch, profile eligibility and workspace plugins stay in the enrolled project.
 * The CLI, working tools and agent jobs receive only this thread's checkout as their default directory. */
import { join } from "node:path";
import type { Commit, SwarmTask } from "@omfp/protocol";
import type { Permit } from "../agent/tasks.ts";
import type { KernelContext } from "../kernel/context.ts";
import { workerGrant } from "../peer/enrollment.ts";
import { Checkout, matches } from "../peer/protocol.ts";
import { RpcFailure } from "../rpc.ts";
import { lease, type Receipt } from "./book.ts";
import { Git, Staging } from "./git.ts";
import { current, type Outcome, type Ticket } from "./schedule.ts";
import type { Targets } from "./targets.ts";

export type Checkouts = ReturnType<typeof checkouts>;
function assignment({ view, incoming }: Receipt, task: SwarmTask) {
  if (!view.target) return incoming?.request.checkout;
  const repair = view.jobs.find((j) => j.task.id === task.id)?.repair;
  if (repair) return Checkout({ role: "writer", base: repair.from, start: repair.from });
  const { base } = view.target;
  const role = task.role ?? "coordinator";
  const start = role === "reviewer" ? view.jobs.find((j) => j.task.id === task.parent)?.commit : base;
  return start && (role !== "reviewer" || start !== base) ? Checkout({ role, base, start }) : undefined;
}
export function checkouts(k: KernelContext, targets: Targets) {
  function project({ view, delivery }: Receipt) {
    if (!view.target || !delivery)
      throw new RpcFailure(
        "unauthorized",
        "A checked run needs a saved integration grant. No Git operation started. Select a registered target.",
      );
    return targets.resolve(k.workspaces.require(view.workspaceId).path, view.target, delivery);
  }
  function integration(entry: Receipt, signal: AbortSignal) {
    const rule = project(entry);
    return new Git(
      rule.workspace,
      join(k.paths.dataDir, "checkouts"),
      rule,
      signal,
      (step, cause) => {
        const detail = cause instanceof RpcFailure ? JSON.stringify(cause.details) : "not available";
        k.log(
          `Run ${entry.view.runId} could not complete ${step}. Check the saved receipt and target. Git status ${detail}`,
        );
      },
      () => {
        project(entry);
      },
    );
  }
  function exchange(cwd: string, permit: Permit, destination: string) {
    return new Staging(
      cwd,
      join(k.paths.dataDir, "checkouts"),
      permit.signal,
      () => {
        if (!permit.current())
          throw new RpcFailure(
            "conflict",
            "The peer checkout grant changed. No further Git action was sent. Check the existing assignment.",
          );
      },
      destination,
    );
  }
  function staging(entry: Receipt, permit: Permit) {
    const worker = lease(entry),
      revision = entry.bindings[0]?.revision;
    const cwd = k.workspaces.require(entry.view.workspaceId).path;
    const destination = worker && revision && workerGrant(k.paths.configDir, cwd, revision, worker)?.staging;
    return destination ? exchange(cwd, permit, destination) : undefined;
  }
  function transfer(entry: Receipt, ticket: Ticket, permit: Permit, destination: string) {
    const job = current(entry.view, ticket);
    const checkout = job && assignment(entry, job.task);
    if (!checkout || !entry.delivery) return;
    const cwd = k.workspaces.require(entry.view.workspaceId).path;
    const stage = exchange(cwd, permit, destination);
    const { role, base, start } = checkout;
    return Object.freeze({
      checkout,
      async share() {
        if (role !== "reviewer") await integration(entry, permit.signal).fetch();
        await stage.share(base, start);
      },
      async take(commit: Commit) {
        if (role === "writer") await stage.receive(base, commit);
      },
    });
  }
  function permitted(entry: Receipt) {
    if (!entry.delivery) return true;
    try {
      project(entry);
      return true;
    } catch (error) {
      if (!(error instanceof RpcFailure)) throw error;
      return false;
    }
  }
  async function run(
    entry: Receipt,
    ticket: Ticket,
    permit: Permit,
    turn: (permit: Permit, brief: string) => Promise<Outcome>,
  ): Promise<Outcome> {
    const { view } = entry;
    const job = current(view, ticket);
    if (!job || !permit.current()) return { kind: "refused", reason: "grant" };
    const spec = assignment(entry, job.task);
    if (!spec) return view.target ? { kind: "failed", reason: "dependency" } : turn(permit, "");
    const { threadId } = ticket.at;
    const { role, start, base } = spec;
    const repo = view.target ? integration(entry, permit.signal) : staging(entry, permit);
    if (!repo) return { kind: "refused", reason: "grant" };
    const resume = !!k.threads.get(threadId);
    if (!resume) {
      if (repo instanceof Staging) await repo.receive(base, start);
      else if (role !== "reviewer") await repo.fetch();
    }
    const directory = await repo.checkout(threadId, start, resume);
    if (!permit.current()) return { kind: "refused", reason: "grant" };
    const brief =
      role === "reviewer"
        ? `Review commit ${start} in this checkout. Leave it unchanged. To approve, put APPROVE ${start} alone on the first line. Otherwise explain the findings.`
        : role === "writer"
          ? `Commit your changes on the assigned branch and leave a clean tree. Each final commit needs a reviewer child. Start a new reviewer if you edit after review. Base ${start}.`
          : !view.target
            ? `Coordinate the work starting at ${start}. The originating daemon owns the final review, checks and push.`
            : `Checked delivery to ${view.target.name} / ${view.target.branch}, starting at ${start}. Only writer commits approved by their own reviewer children can be published. The daemon runs ${view.target.suite} and pushes after the final turn.`;
    const result = await turn(Object.freeze({ ...permit, directory }), brief);
    if (result.kind !== "done" || role === "coordinator" || !permit.current()) return result;
    await repo.checkout(threadId, start, true);
    const commit = await repo.head(directory, start, job.repair?.patches);
    if (!matches(spec, commit)) return { kind: "failed", reason: "failed" };
    if (repo instanceof Staging && role === "writer") await repo.share(base, commit);
    return { ...result, commit };
  }
  return Object.freeze({
    permitted,
    integration,
    run,
    transfer,
    workspace: (id: string) => k.workspaces.get(id)?.path,
  });
}
