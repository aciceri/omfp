/** DMN-1751. Each direction has a different bearer grant for one project, one profile and one local workspace.
 * Only operator-owned enrollment can choose a destination. Each end uses its own filesystem and login. */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { decode } from "@omfp/core";
import { HarnessIdentity, HarnessKind, Offer, ProfileName, SwarmSlots, SwarmVersion } from "@omfp/protocol";
import { machine } from "../native/profiles.ts";
import { destination, field, path, reasonOf, settings } from "../operator.ts";
import { RpcFailure } from "../rpc.ts";

const { bounded, exact, struct, where } = decode;
const scope = {
  project: ProfileName,
  profile: ProfileName,
  workspace: path,
  kind: HarnessKind,
  account: ProfileName,
  token: Offer,
  staging: decode.optional(destination),
};
const origin = where(field, (s) => {
  const u = new URL(s);
  return (
    u.origin === s &&
    (u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(u.hostname)))
  );
});
const Send = exact(struct({ ...scope, node: ProfileName, origin }));
const Receive = exact(struct({ ...scope, source: ProfileName }));
export type Send = decode.Of<typeof Send>;
export type Receive = decode.Of<typeof Receive>;
const Config = where(
  exact(struct({ version: SwarmVersion, imports: bounded(Send, 32), exports: bounded(Receive, 32) })),
  (c) => {
    const all = [...c.imports, ...c.exports];
    return (
      new Set(all.map((r) => r.token)).size === all.length &&
      new Set(c.imports.map((r) => JSON.stringify([r.workspace, r.node, r.profile]))).size === c.imports.length
    );
  },
);
const none: readonly Send[] = Object.freeze([]);

function read(dir: string | undefined) {
  if (!dir) return;
  try {
    return settings(dir, "peers.json", Config);
  } catch (cause) {
    throw new RpcFailure(
      "conflict",
      "Cannot use peers.json. No peer was selected. Check file ownership, owner-only permissions, version 1, distinct keys and HTTPS or loopback origins.",
      { reason: reasonOf(cause) },
    );
  }
}
export function importSeats(dir: string | undefined, cwd: string) {
  const rules = read(dir)?.imports;
  if (!rules?.length) return none;
  const workspace = realpathSync(cwd);
  return Object.freeze(rules.filter((r) => r.workspace === workspace));
}
export function authorise(dir: string | undefined, header: string | null) {
  if (!header || !/^Bearer [0-9a-f]{64}$/.test(header)) return;
  const token = Buffer.from(header.slice(7), "hex");
  return read(dir)?.exports.find((r) => timingSafeEqual(token, Buffer.from(r.token, "hex")));
}
export const Seat = where(
  exact(
    struct({
      identity: exact(HarnessIdentity),
      slots: SwarmSlots,
      nodeSlots: SwarmSlots,
      revision: Offer,
      staging: decode.optional(decode.bool),
    }),
  ),
  (s) => s.identity.tools === "native" && s.identity.access === "full" && s.identity.checksLogin,
);
export type Seat = decode.Of<typeof Seat>;
export function acceptSeat(dir: string | undefined, rule: Receive): Seat {
  return enrolled(dir, rule).seat;
}
export function enrolled(dir: string | undefined, rule: Receive) {
  const host = machine(dir, rule.workspace);
  const p = host.profiles.find((p) => p.binding.identity.id === rule.profile);
  const identity = p?.binding.identity;
  if (
    !p ||
    !identity ||
    identity.kind !== rule.kind ||
    identity.account !== rule.account ||
    identity.tools !== "native" ||
    identity.access !== "full" ||
    !identity.checksLogin
  )
    throw new RpcFailure(
      "unauthorized",
      "The receiving account must allow this project, verify the login and offer full access with native tools only. No turn started. Check the enrollment.",
    );
  const revision = issue(rule, p.binding.revision);
  return Object.freeze({
    seat: Seat({ identity, revision, slots: p.slots, nodeSlots: host.slots, ...(rule.staging && { staging: true }) }),
    binding: p.binding,
  });
}
export function accepts(rule: Send, seat: Pick<Seat, "identity">) {
  const { identity: i } = seat;
  return i.node === rule.node && i.id === rule.profile && i.account === rule.account && i.kind === rule.kind;
}
function issue(rule: Receive, revision: string) {
  return createHmac("sha256", rule.token)
    .update(JSON.stringify([rule, revision]))
    .digest("hex");
}
export function channelId(rule: Receive) {
  return createHash("sha256").update(JSON.stringify(rule)).digest("hex");
}
type Project = Pick<Receive, "source" | "project">;
export function sameProject(rule: Receive, assignment: Project) {
  return rule.source === assignment.source && rule.project === assignment.project;
}
export interface WorkerLease extends Project {
  readonly channel: string;
  readonly grant: string;
  readonly until: number;
}
export function workerGrant(dir: string | undefined, workspace: string, revision: string, lease: WorkerLease) {
  const rule = read(dir)?.exports.find(
    (r) =>
      r.workspace === workspace &&
      sameProject(r, lease) &&
      channelId(r) === lease.channel &&
      issue(r, revision) === lease.grant,
  );
  return rule && Object.freeze({ staging: rule.staging });
}
export function importId(source: string, rule: Send) {
  return createHash("sha256")
    .update(JSON.stringify([source, rule]))
    .digest("hex");
}
