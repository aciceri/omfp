/** DMN-1748. Serialize by destination and branch across runs. Only the dispatcher can record a transition. */
import { Publication, reviewed, SwarmView } from "@omfp/protocol";
import { RpcFailure } from "../rpc.ts";
import type { Receipt } from "./book.ts";
import { type Integration, observe, publish } from "./publish.ts";

export type OpenIntegration = (entry: Receipt, signal: AbortSignal) => Integration;
type Active = { readonly id: string; readonly cancel: AbortController };
const failed = (reason: Extract<Publication, { kind: "failed" }>["reason"]) => Publication({ kind: "failed", reason });
export class Outbox {
  readonly #suspended = new Set<string>();
  readonly #locks = new Map<string, Active>();
  constructor(
    private readonly open: OpenIntegration | undefined,
    private readonly get: (id: string) => Receipt | undefined,
    private readonly save: (entry: Receipt, view: SwarmView) => Receipt,
    private readonly wake: () => void,
    private readonly report: (cause: unknown) => void,
  ) {}
  consider(entry: Receipt) {
    const { delivery, view } = entry;
    if (!delivery || !view.jobs.every((j) => j.step.kind === "done")) return false;
    const prior = view.publication;
    if (prior ? prior.kind !== "sending" && prior.kind !== "checking" : view.mode !== "running") return true;
    const { lock } = delivery;
    if (this.#locks.has(lock) || this.#suspended.has(view.runId)) return true;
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
        if (owned()) record(outcome);
      })
      .catch((cause: unknown) => {
        // Losing custody of a receipt is a lifetime boundary. A fresh owner must reread the saved state.
        this.#suspended.add(id);
        this.report(cause);
      })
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
