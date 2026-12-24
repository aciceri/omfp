/** DMN-1748, DMN-1773. Serialize by destination and branch across runs. Only the dispatcher can record a transition. */
import { Publication, reviewed, type SwarmRepair, SwarmView } from "@omfp/protocol";
import { RpcFailure } from "../rpc.ts";
import type { Receipt } from "./book.ts";
import { type Integration, observe, publish } from "./publish.ts";
import { pending } from "./schedule.ts";

/** DMN-1779. Reopen the coordinator for one new child. Keep earlier reports, reviews and charges. */
function repair(view: SwarmView, fault: SwarmRepair) {
  const { publication, jobs, repairOn: on, target, ...run } = view;
  const [lead, ...done] = jobs;
  if (
    !on ||
    !target ||
    publication?.kind !== "checking" ||
    run.mode === "stopped" ||
    lead?.step.kind !== "done" ||
    jobs.length > 62 ||
    jobs.some((j) => j.repair)
  )
    return;
  const taken = new Set(jobs.map((j) => j.task.id));
  let n = 1;
  while (taken.has(`repair-${n}`) || taken.has(`review-repair-${n}`)) n++;
  const id = `repair-${n}`;
  const problem =
    fault.kind === "checks"
      ? `The ${target.suite} suite failed on ${fault.candidate}.`
      : "The reviewed changes could not merge cleanly.";
  const goal = `Repair the integration. ${problem} Start from ${fault.from}. Merge every reviewed commit, preserve their history and fix the combined tree. Leave the destination alone.\nReviewed commits: ${fault.patches.join(" ")}`;
  return SwarmView({
    ...run,
    target,
    repairOn: on,
    revision: run.revision + 1,
    jobs: [
      { ...lead, step: { kind: "waiting", at: lead.step.at } },
      ...done,
      { ...pending({ id, parent: lead.task.id, on, role: "writer", goal }), repair: fault },
      pending({
        id: `review-${id}`,
        parent: id,
        role: "reviewer",
        goal: "Review the repair. Check the combined behavior and confirm no change was lost.",
      }),
    ],
  });
}

export type OpenIntegration = (entry: Receipt, signal: AbortSignal) => Integration;
type Active = { readonly id: string; readonly cancel: AbortController };
const failed = (reason: Extract<Publication, { kind: "failed" }>["reason"]) => Publication({ kind: "failed", reason });
export class Outbox {
  readonly #locks = new Map<string, Active>();
  constructor(
    private readonly open: OpenIntegration | undefined,
    private readonly get: (id: string) => Receipt | undefined,
    private readonly save: (entry: Receipt, view: SwarmView) => void,
    private readonly wake: () => void,
    private readonly report: (cause: unknown) => void,
  ) {}
  consider(entry: Receipt) {
    const { delivery, view } = entry;
    if (!delivery || !view.jobs.every((j) => j.step.kind === "done")) return false;
    const prior = view.publication;
    if (prior ? prior.kind !== "sending" && prior.kind !== "checking" : view.mode !== "running") return true;
    const { lock } = delivery;
    if (this.#locks.has(lock)) return true;
    const id = view.runId,
      cancel = new AbortController();
    this.#locks.set(lock, { id, cancel });
    const owned = () => (this.#locks.get(lock)?.cancel === cancel ? this.get(id) : undefined);
    const record = (publication: Publication) => {
      const current = owned();
      if (!current)
        throw new RpcFailure(
          "conflict",
          "The integration owner changed. Inspect the saved branch state before proceeding.",
        );
      this.save(current, SwarmView({ ...current.view, revision: current.view.revision + 1, publication }));
    };
    const send = async () => {
      // Only an explicit inspection or a restart can encounter an old send. Neither path retries.
      if (prior?.kind === "checking") return failed("interrupted");
      const patches = reviewed(view);
      if (!patches) return failed("review");
      if (!this.open)
        throw new RpcFailure("unsupported", "No integrator is available. Inspect the target with the original daemon.");
      const repo = this.open(entry, cancel.signal);
      if (prior?.kind === "sending") return observe(repo, prior);
      record(Publication({ kind: "checking" }));
      return publish(repo, patches, {
        current: () => !!owned() && !cancel.signal.aborted,
        repair: !!view.repairOn && !view.jobs.some((j) => j.repair),
        record: (tested) => record(Publication({ ...tested, kind: "sending" })),
      });
    };
    send()
      .catch((cause: unknown) => {
        if (!cancel.signal.aborted) this.report(cause);
        const latest = owned()?.view.publication;
        if (latest?.kind === "sending") return Publication({ ...latest, kind: "unconfirmed" });
        return failed(
          cancel.signal.aborted
            ? "stopped"
            : cause instanceof RpcFailure && cause.code === "unauthorized"
              ? "grant"
              : "git",
        );
      })
      .then((outcome) => {
        const current = owned();
        if (!current) return;
        if ("patches" in outcome) {
          const next = repair(current.view, outcome);
          if (next) this.save(current, next);
          else record(failed(cancel.signal.aborted ? "stopped" : outcome.kind));
        } else record(outcome);
      })
      .catch(this.report)
      .finally(() => {
        if (this.#locks.get(lock)?.cancel === cancel) {
          this.#locks.delete(lock);
          this.wake();
        }
      });
    return true;
  }
  stop({ delivery, view }: Receipt) {
    const active = delivery && this.#locks.get(delivery.lock);
    if (active?.id === view.runId) active.cancel.abort();
  }
  close() {
    for (const { cancel } of this.#locks.values()) cancel.abort();
    this.#locks.clear();
  }
}
