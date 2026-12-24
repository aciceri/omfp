/** DMN-1749. Dispatch, profile eligibility and workspace plugins stay in the enrolled project.
 * The CLI, working tools and agent jobs receive only this thread's checkout as their default directory. */
import { join } from "node:path";
import type { Permit } from "../agent/tasks.ts";
import type { KernelContext } from "../kernel/context.ts";
import { RpcFailure } from "../rpc.ts";
import type { Receipt } from "./book.ts";
import { Git } from "./git.ts";
import { current, type Outcome, type Ticket } from "./schedule.ts";
import type { Targets } from "./targets.ts";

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
  async function run(
    entry: Receipt,
    ticket: Ticket,
    permit: Permit,
    turn: (permit: Permit, brief: string) => Promise<Outcome>,
  ): Promise<Outcome> {
    const { view } = entry;
    const job = current(view, ticket);
    if (!view.target) return turn(permit, "");
    if (!job || !permit.current()) return { kind: "refused", reason: "grant" };
    const { threadId } = ticket.at;
    const { role, parent } = job.task;
    const start = role === "reviewer" ? view.jobs.find((j) => j.task.id === parent)?.commit : view.target.base;
    if (!start) return { kind: "failed", reason: "dependency" };
    const repo = integration(entry, permit.signal);
    const resume = !!k.threads.get(threadId);
    if (!resume && role !== "reviewer") await repo.fetch();
    const directory = await repo.checkout(threadId, start, resume);
    if (!permit.current()) return { kind: "refused", reason: "grant" };
    const brief =
      role === "reviewer"
        ? `Review commit ${start} in this checkout. Leave it unchanged. To approve, put APPROVE ${start} alone on the first line. Otherwise explain the findings.`
        : role === "writer"
          ? `Commit your changes on the assigned branch and leave a clean tree. Each final commit needs a reviewer child. Start a new reviewer if you edit after review. Base ${start}.`
          : `Checked delivery to ${view.target.name} / ${view.target.branch}, starting at ${start}. Only writer commits approved by their own reviewer children can be published. The daemon runs ${view.target.suite} and pushes after the final turn.`;
    const result = await turn(Object.freeze({ ...permit, directory }), brief);
    if (result.kind !== "done" || !role || !permit.current()) return result;
    await repo.checkout(threadId, start, true);
    const commit = await repo.head(directory, start);
    if ((role === "reviewer") !== (commit === start)) return { kind: "failed", reason: "failed" };
    return { ...result, commit };
  }
  return { project, integration, run };
}
