/**
 * One SQLite row per run (DMN-1740). A conditional write is the dispatch boundary. No transaction waits
 * for a model, peer or filesystem. A repeated request reads the original receipt even after a restart.
 */
import { createHash } from "node:crypto";
import { decode } from "@omfp/core";
import {
  Offer,
  ProfileName,
  type SwarmMember,
  type SwarmPlan,
  SwarmSlots,
  SwarmSummary,
  SwarmView,
  swarmStatus,
} from "@omfp/protocol";
import type { FeatureStore } from "../kernel/context.ts";
import { ulid } from "../kernel/ids.ts";
import type { WorkerLease } from "../peer/enrollment.ts";
import { Incoming, matches } from "../peer/protocol.ts";
import { RpcFailure } from "../rpc.ts";
import { begin } from "./schedule.ts";

const { bounded, exact, fail, optional, struct, where } = decode;
const Peer = exact(struct({ key: Offer, slots: SwarmSlots, nodeSlots: SwarmSlots, staging: optional(decode.bool) }));
const pin = exact(struct({ name: ProfileName, revision: optional(Offer), peer: optional(Peer) }));
const Delivery = exact(struct({ revision: Offer, lock: Offer }));
export type Delivery = decode.Of<typeof Delivery>;
const contents = exact(
  struct({
    view: SwarmView,
    bindings: bounded(pin, 32, 1),
    delivery: optional(Delivery),
    incoming: optional(Incoming),
  }),
);
export type Receipt = decode.Of<typeof contents>;

// The view and its private assignment are decoded independently. Check their relation before writing and on read.
function consistent({ view, bindings, delivery, incoming }: Receipt) {
  return (
    view.received === incoming?.source &&
    (!incoming ||
      (!bindings[0]?.peer &&
        incoming.request.ticket.task === view.jobs[0]?.task.id &&
        (view.jobs[0].step.kind !== "done" || matches(incoming.request.checkout, view.jobs[0].commit)))) &&
    !!view.target === !!delivery &&
    !bindings.some((b) => b.peer && b.name === view.repairOn) &&
    bindings.length === view.pool.length &&
    bindings.every(({ name, revision, peer }, i) => {
      const member = view.pool[i];
      return (
        member?.name === name &&
        (member.kind === "pi"
          ? !revision && !peer
          : !!revision &&
            (!peer ||
              ((!delivery || peer.staging === true) &&
                member.identity.access === "full" &&
                member.identity.tools === "native" &&
                member.identity.checksLogin)))
      );
    })
  );
}
const Receipt = where(contents, consistent);
export function lease({ incoming }: Receipt): WorkerLease | undefined {
  if (!incoming) return;
  const {
    source,
    project,
    channel,
    request: { grant, until },
  } = incoming;
  return Object.freeze({ source, project, channel, grant, until });
}
export type Enrollment =
  | { readonly member: Extract<SwarmMember, { kind: "pi" }> }
  | {
      readonly member: Extract<SwarmMember, { kind: "native" }>;
      readonly revision: string;
      readonly peer?: decode.Of<typeof Peer>;
    };

interface Row {
  id: string;
  workspace: string;
  revision: number;
  snapshot: string;
  digest: string;
  status: string;
  coordinator: string;
  active: number;
}
function read(row: Row) {
  try {
    if (row.snapshot.length > 8 * 1024 * 1024) fail();
    const receipt = Receipt(JSON.parse(row.snapshot));
    const { view } = receipt;
    if (
      view.runId !== row.id ||
      view.workspaceId !== row.workspace ||
      view.revision !== row.revision ||
      view.jobs[0]?.task.id !== row.coordinator ||
      swarmStatus(view) !== row.status ||
      Number(open(view)) !== row.active
    )
      fail();
    return receipt;
  } catch {
    throw new RpcFailure(
      "internal",
      "A swarm receipt is unreadable. Dispatch is suspended. Restore a compatible database before resuming.",
    );
  }
}

export function open(view: SwarmView) {
  return !["done", "incomplete", "stopped"].includes(swarmStatus(view));
}
function columns(receipt: Receipt) {
  const status = swarmStatus(receipt.view);
  return {
    status,
    active: Number(open(receipt.view)),
    snapshot: JSON.stringify(receipt),
  };
}
export const runLimit = 32;
const limit = runLimit;

/** Decode the owner before allowing another operation to dispose of one of its sessions. */
export function readRun(store: FeatureStore, id: string) {
  const row = store.db.query<Row, [string]>("SELECT * FROM swarms WHERE id=?").get(id);
  if (!row) throw new RpcFailure("not_found", "No such swarm. Refresh the workspace's runs.");
  return read(row);
}
export class RunBook {
  constructor(private readonly store: FeatureStore) {
    store.migrate("swarms", [
      `CREATE TABLE swarms(id TEXT PRIMARY KEY, workspace TEXT NOT NULL, request TEXT NOT NULL,
        digest TEXT NOT NULL, revision INTEGER NOT NULL, coordinator TEXT NOT NULL, status TEXT NOT NULL,
        active INTEGER NOT NULL, snapshot TEXT NOT NULL, UNIQUE(workspace,request)) STRICT`,
      "CREATE INDEX swarms_active ON swarms(active,id)",
      "CREATE INDEX swarms_recent ON swarms(workspace,id)",
      "CREATE TABLE swarm_withdrawals(id TEXT PRIMARY KEY, expires INTEGER NOT NULL) STRICT",
    ]);
  }
  find(workspace: string, request: string) {
    const row = this.store.db
      .query<Row, [string, string]>("SELECT * FROM swarms WHERE workspace=? AND request=?")
      .get(workspace, request);
    return row ? read(row) : undefined;
  }
  withdrawn(key: string, now: number, until?: number) {
    const db = this.store.db;
    if (until !== undefined) {
      db.query("DELETE FROM swarm_withdrawals WHERE expires<=?").run(now);
      db.query(`INSERT INTO swarm_withdrawals(id,expires)
      SELECT ?1,?2 WHERE (SELECT COUNT(*) FROM swarm_withdrawals)<4096
      ON CONFLICT(id) DO UPDATE SET expires=max(expires,excluded.expires)`).run(key, until);
    }
    const row = db.query<{ expires: number }, [string]>("SELECT expires FROM swarm_withdrawals WHERE id=?").get(key);
    return !!row && row.expires >= (until ?? now);
  }
  get(id: string) {
    return readRun(this.store, id);
  }
  active(): readonly Receipt[] {
    const rows = this.store.db
      .query<Row, [number]>("SELECT * FROM swarms WHERE active=1 ORDER BY id LIMIT ?")
      .all(limit + 1);
    if (rows.length > limit)
      throw new RpcFailure(
        "internal",
        "The store exceeds the active swarm limit. Dispatch is suspended. Check the stored runs.",
      );
    return Object.freeze(rows.map(read));
  }
  list(workspace: string, before?: string): readonly SwarmSummary[] {
    return Object.freeze(
      this.store.db
        .query<unknown, [string, string]>(
          "SELECT id AS runId,coordinator,status FROM swarms WHERE workspace=? AND id<? ORDER BY id DESC LIMIT 50",
        )
        .all(workspace, before ?? "~")
        .map(SwarmSummary),
    );
  }
  start(plan: SwarmPlan, enroll: () => readonly Enrollment[], grant?: () => Delivery, incoming?: Incoming): Receipt {
    const db = this.store.db;
    const digest = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
    const { workspaceId: workspace, requestId: request } = plan;
    const existing = () => {
      const row = db
        .query<Row, [string, string]>("SELECT * FROM swarms WHERE workspace=? AND request=?")
        .get(workspace, request);
      if (!row) return;
      if (row.digest !== digest)
        throw new RpcFailure(
          "conflict",
          "This request already names a different plan. Nothing started. Check the original or choose a fresh request ID.",
        );
      return read(row);
    };
    const prior = existing();
    if (prior) return prior;
    const seats = enroll();
    const id = ulid();
    const bindings = seats.map(({ member, ...grant }) => ({ name: member.name, ...grant }));
    const view = begin(
      id,
      plan,
      seats.map((s) => s.member),
    );
    const receipt = Receipt({
      view: incoming ? SwarmView({ ...view, received: incoming.source }) : view,
      bindings,
      ...(plan.target && { delivery: grant?.() }),
      ...(incoming && { incoming }),
    });
    const coordinator = plan.tasks[0]?.id ?? fail();
    const values = { id, workspace, request, digest, coordinator, ...columns(receipt) };
    return db
      .transaction(() => {
        const retry = existing();
        if (retry) return retry;
        const count = db.query<{ n: number }, []>("SELECT count(*) AS n FROM swarms WHERE active=1").get()?.n ?? limit;
        if (count >= limit)
          throw new RpcFailure(
            "limit_reached",
            "There are 32 open swarms. Nothing started. Finish or stop an existing run first.",
          );
        db.query(`INSERT INTO swarms(id,workspace,request,digest,revision,coordinator,status,active,snapshot)
        VALUES ($id,$workspace,$request,$digest,0,$coordinator,$status,$active,$snapshot)`).run(values);
        return receipt;
      })
      .immediate();
  }
  save(previous: Receipt, view: SwarmView, incoming = previous.incoming): Receipt {
    if (previous.view === view) return previous;
    const { runId: id, revision: before, workspaceId: workspace } = previous.view;
    const next = Object.freeze({ ...previous, view, ...(incoming && { incoming }) });
    if (view.runId !== id || view.workspaceId !== workspace || view.revision !== before + 1)
      throw new RpcFailure(
        "internal",
        "The proposed update needs the same swarm and the next revision. Dispatch is suspended. Reload this run.",
        { before, proposed: view.revision },
      );
    if (view.jobs[0]?.task.id !== previous.view.jobs[0]?.task.id || !consistent(next))
      throw new RpcFailure(
        "internal",
        "The swarm update does not match the saved assignment. Its effects may be unknown. Check the original run before continuing.",
        Object.freeze({
          before,
          proposed: view.revision,
          expected: incoming?.request.checkout?.role ?? "no checkout",
          hasCommit: !!view.jobs[0]?.commit,
        }),
      );
    const written = this.store.db
      .query(`UPDATE swarms SET snapshot=$snapshot, revision=revision+1, status=$status, active=$active
      WHERE id=$id AND workspace=$workspace AND revision=$before`)
      .run({ id, workspace, before, ...columns(next) });
    if (written.changes !== 1)
      throw new RpcFailure("conflict", "This swarm changed. No update was recorded. Refresh its state before acting.");
    return next;
  }
}
