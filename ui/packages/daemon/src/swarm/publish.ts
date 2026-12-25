/** DMN-1745. Check the actual merge, checkpoint the exact lease, then send once. */
import { type Commit, Publication, SwarmRepair, Tested } from "@omfp/protocol";

export interface Integration {
  tip(): Promise<Commit>;
  problem(operation: "push" | "inspect" | "checks" | "cleanup", cause: unknown): void;
  prepare(from: Commit, patches: readonly Commit[]): Promise<Commit | undefined>;
  check(commit: Commit): Promise<boolean>;
  /** Start a conditional update synchronously, before yielding to a stop. */
  push(tested: Tested): Promise<void>;
}

export async function observe(repo: Pick<Integration, "tip" | "problem">, tested: Tested) {
  const actual = await Promise.try(() => repo.tip()).catch((cause: unknown) => repo.problem("inspect", cause));
  return Publication({ ...tested, kind: actual === tested.commit ? "confirmed" : "unconfirmed" });
}

export async function publish(
  repo: Integration,
  patches: readonly Commit[],
  claim: {
    current(): boolean;
    readonly repair?: boolean;
    /** Persist before sending. Throw if the grant or the durable revision changed. */
    record(tested: Tested): void;
  },
): Promise<Publication | SwarmRepair> {
  const stopped = Publication({ kind: "failed", reason: "stopped" });
  if (!patches.length) return Publication({ kind: "failed", reason: "review" });
  const inputs = Object.freeze([...patches]);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!claim.current()) return stopped;
    const from = await repo.tip();
    if (!claim.current()) return stopped;
    const commit = await repo.prepare(from, inputs);
    if (!claim.current()) return stopped;
    if (!commit && claim.repair) return SwarmRepair({ kind: "conflict", from, patches: inputs });
    if (!commit || commit === from) return Publication({ kind: "failed", reason: "conflict" });
    const tested = Tested({ from, commit });
    const passed = await repo.check(commit);
    if (!claim.current()) return stopped;
    if (!passed && claim.repair) return SwarmRepair({ kind: "checks", from, candidate: commit, patches: inputs });
    if (!passed) return Publication({ kind: "failed", reason: "checks" });
    if ((await repo.tip()) !== from) continue;
    if (!claim.current()) return stopped;
    claim.record(tested);
    // A transport error may follow an accepted update. Reconcile from the branch in either case.
    await Promise.try(() => repo.push(tested)).catch((cause: unknown) => repo.problem("push", cause));
    return observe(repo, tested);
  }
  return Publication({ kind: "failed", reason: "moved" });
}
