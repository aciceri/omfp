/**
 * The workspace host's cancellation lifecycle for declared tools, URI schemes and file readers
 * (DMN-1211, DMN-1213, DMN-1217, DMN-1244). Each caller keeps its own register; each declaration
 * owns the controllers to abort when disposed.
 */

import { RpcFailure } from "../rpc.ts";

/** Late cancels look like early ones; remember only a bounded number, oldest first. */
const EARLY_CANCELS = 256;

export class CancellableRuns {
  private readonly running = new Map<string, AbortController>();
  private readonly early = new Set<string>();

  constructor(private readonly kind: "run" | "read") {}

  async run<T>(
    id: string,
    controllers: Set<AbortController>,
    cancelled: (early: boolean) => string,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.running.has(id)) throw new RpcFailure("conflict", `${this.kind} ${id} is already running`);
    if (this.early.delete(id)) throw new RpcFailure("aborted", cancelled(true));
    const controller = new AbortController();
    const { signal } = controller;
    const { promise: aborted, reject } = Promise.withResolvers<never>();
    const abort = () => reject(new RpcFailure("aborted", cancelled(false)));
    signal.addEventListener("abort", abort, { once: true });
    this.running.set(id, controller);
    controllers.add(controller);
    try {
      // The race also observes any rejection from work after cancellation.
      return await Promise.race([work(signal), aborted]);
    } finally {
      this.running.delete(id);
      controllers.delete(controller);
      signal.removeEventListener("abort", abort);
    }
  }

  cancel(id: string): void {
    const controller = this.running.get(id);
    if (controller !== undefined) {
      controller.abort();
      return;
    }
    this.early.add(id);
    if (this.early.size > EARLY_CANCELS) {
      const oldest = this.early.values().next();
      if (!oldest.done) this.early.delete(oldest.value);
    }
  }
}
