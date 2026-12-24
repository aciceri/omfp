/** DMN-1755. The window sees a daemon-local choice. The receipt pins the direction and
 * the receiver's revision without copying its token, server address or login. */
import { createHmac } from "node:crypto";
import { HarnessCatalog } from "@omfp/protocol";
import { type Clock, systemClock } from "../features/jobs/clock.ts";
import { secret } from "../kernel/ids.ts";
import { machine } from "../native/profiles.ts";
import { RpcFailure } from "../rpc.ts";
import type { Enrollment } from "../swarm/book.ts";
import { exchange } from "./channel.ts";
import { accepts, importId, importSeats, type Seat, type Send } from "./enrollment.ts";

interface Offered {
  readonly cwd: string;
  readonly key: string;
  readonly seat: Seat;
  readonly staging: boolean;
}
export interface Route {
  readonly rule: Send;
  readonly source: string;
  readonly key: string;
}
export class Peers {
  readonly #epoch = secret();
  readonly #seen = new Map<string, Offered>();
  readonly #pending = new Map<string, Promise<HarnessCatalog>>();
  readonly #busy = new Map<string, number>();
  constructor(
    private readonly dir: string | undefined,
    private readonly clock: Clock = systemClock,
  ) {}

  defer(key: string) {
    const now = this.clock.now();
    for (const [id, until] of this.#busy) if (until <= now) this.#busy.delete(id);
    if (this.#busy.size < 256) this.#busy.set(key, now + 2_000);
  }
  retryAt(key: string) {
    return this.#busy.get(key) ?? 0;
  }

  routes(cwd: string) {
    const rules = importSeats(this.dir, cwd);
    const source = rules.length ? machine(this.dir, cwd).node : "";
    return Object.freeze(
      rules
        .filter((rule) => rule.node !== source)
        .map((rule): Route => Object.freeze({ rule, source, key: importId(source, rule) })),
    );
  }
  list(cwd: string) {
    const pending = this.#pending.get(cwd);
    if (pending) return pending;
    if (this.#pending.size >= 2)
      throw new RpcFailure(
        "limit_reached",
        "Two workspaces are checking remote accounts. No other request was sent. Refresh this list shortly.",
      );
    const result = this.#discover(cwd).finally(() => this.#pending.delete(cwd));
    this.#pending.set(cwd, result);
    return result;
  }

  async #discover(cwd: string) {
    const routes = this.routes(cwd);
    const seats = await Promise.all(
      routes.map(async ({ source, rule, key }) => {
        try {
          const reply = await exchange(rule, source, { action: "offer" });
          if (reply.kind !== "seat" || !accepts(rule, reply.seat)) return;
          const { seat, busy } = reply;
          const offer = createHmac("sha256", this.#epoch).update(key).update(seat.revision).digest("hex");
          return { key, seat, offer, busy, staging: !!rule.staging && seat.staging === true };
        } catch (error) {
          if (!(error instanceof RpcFailure)) throw error;
          return;
        }
      }),
    );
    const current = new Set(this.routes(cwd).map((r) => r.key));
    for (const [id, entry] of this.#seen) if (entry.cwd === cwd) this.#seen.delete(id);
    const profiles = seats.flatMap((item) => {
      if (!item || !current.has(item.key)) return [];
      const { key, seat, offer, busy, staging } = item;
      if (busy) this.defer(key);
      else this.#busy.delete(key);
      if (this.#seen.size >= 256) {
        const oldest = this.#seen.keys().next();
        if (!oldest.done) this.#seen.delete(oldest.value);
      }
      this.#seen.set(offer, Object.freeze({ cwd, key, seat, staging }));
      return [{ offer, identity: seat.identity, busy, ...(staging && { staging: true }) }];
    });
    return HarnessCatalog({ profiles, unavailable: routes.length - profiles.length });
  }

  enroll(cwd: string, name: string, offer: string): Enrollment | undefined {
    const hit = this.#seen.get(offer);
    if (!hit || !this.routes(cwd).some((r) => r.key === hit.key)) return;
    const {
      seat: { identity, revision, slots, nodeSlots },
      key,
    } = hit;
    return Object.freeze({
      member: Object.freeze({ name, kind: "native" as const, identity }),
      revision,
      peer: Object.freeze({ key, slots, nodeSlots, ...(hit.staging && { staging: true }) }),
    });
  }
}
