/** DMN-1799. A project can exchange inert drafts in either direction. No worker enrollment is implied. */
import { createHmac } from "node:crypto";
import { decode } from "@omfp/core";
import { HandoffId, HandoffText, MachineOrigin, Offer, ProfileName } from "@omfp/protocol";
import { path, reasonOf, settings } from "../operator.ts";
import { bearer, endpoint, post } from "../peer/http.ts";
import { RpcFailure } from "../rpc.ts";

const { exact, where, struct, bounded } = decode;
const version = where(decode.int, (n) => n === 1);
const Rule = exact(
  struct({ workspace: path, project: ProfileName, node: ProfileName, origin: MachineOrigin, token: Offer }),
);
const Config = where(
  exact(struct({ version, node: ProfileName, links: bounded(Rule, 32) })),
  ({ node, links }) =>
    links.every((l) => l.node !== node) &&
    new Set(links.map((l) => l.token)).size === links.length &&
    new Set(links.map((l) => JSON.stringify([l.node, l.project]))).size === links.length,
);
export const stamp = (key: string, ...fields: readonly string[]) =>
  createHmac("sha256", key).update(JSON.stringify(fields)).digest("hex");

export function paired(dir: string | undefined) {
  try {
    const config = dir === undefined ? undefined : settings(dir, "handoffs.json", Config);
    return Object.freeze(
      config?.links.map((rule) => {
        const { node, project, origin, workspace, token } = rule;
        const local = config.node;
        const key = (from: string, to: string) => stamp(token, "handoff/1", from, to, project);
        return Object.freeze({
          local,
          workspace,
          peer: Object.freeze({ node, project, origin }),
          revision: stamp(token, "pair", local, node, project, origin, workspace),
          token: key(node, local),
          outgoing: key(local, node),
        });
      }) ?? [],
    );
  } catch (cause) {
    throw new RpcFailure(
      "conflict",
      "Cannot use handoffs.json. Check the owner, private permissions, distinct project keys and HTTPS or loopback origins.",
      { reason: reasonOf(cause) },
    );
  }
}
export type Pairing = ReturnType<typeof paired>[number];

export const pathName = "/api/handoff/v1";
const Receipt = exact(struct({ version, id: HandoffId }));
const Envelope = exact(
  struct({ version, id: HandoffId, from: ProfileName, to: ProfileName, project: ProfileName, prompt: HandoffText }),
);

export function receive(dir: string | undefined, save: (link: Pairing, id: string, prompt: string) => void) {
  return endpoint(
    pathName,
    (h) => bearer(h, () => paired(dir)),
    Envelope,
    (link, { id, from, to, project, prompt }) => {
      if (from !== link.peer.node || to !== link.local || project !== link.peer.project) return;
      save(link, id, prompt);
      return Receipt({ version: 1, id });
    },
  );
}
export async function deliver(link: Pairing, id: string, prompt: string) {
  const { origin, node: to, project } = link.peer;
  const envelope = Envelope({ version: 1, id, from: link.local, to, project, prompt });
  await post(
    { origin, token: link.outgoing },
    pathName,
    envelope,
    Receipt,
    "handoffs.send",
    "Could not confirm delivery. No agent was started. Check the other machine's inbox or retry the same draft.",
  );
}
