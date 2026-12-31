/** PRT-654. The same opaque route opens a different local record at each login. */
import { decode } from "@omfp/core";
import { Destination, HandoffText, HarnessAccess, MachineOrigin, Offer, ProfileName } from "./harness.ts";

const { exact, where, struct, str, bounded, oneOf } = decode;
export const HandoffId = where(str, (s) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s),
);
const id = HandoffId,
  workspaceId = ProfileName,
  threadId = ProfileName;
const machine = { node: ProfileName, project: ProfileName, origin: MachineOrigin };
const at = where(decode.int, (n) => n >= 0);
export const ChatSource = exact(struct({ workspaceId, threadId }));
export const HandoffIndex = exact(
  struct({
    targets: bounded(exact(struct({ ...machine, offer: Offer })), 32),
    links: bounded(exact(struct({ ...machine, id, at, side: oneOf(["sent", "received"]) })), 32),
  }),
);
export type HandoffIndex = decode.Of<typeof HandoffIndex>;
export const HandoffInbox = exact(
  struct({
    paired: decode.bool,
    pending: bounded(exact(struct({ id, workspaceId, node: ProfileName, project: ProfileName, at })), 64),
  }),
);
export type InboxEntry = Readonly<decode.Of<typeof HandoffInbox>["pending"][number]>;
export const HandoffRef = exact(struct({ id }));
export const SendDraft = exact(struct({ id, workspaceId, threadId, offer: Offer, prompt: HandoffText }));
export const DismissDraft = exact(struct({ id, grant: Offer }));
export const StartDraft = exact(
  struct({ id, workspaceId, grant: Offer, offer: Destination, access: HarnessAccess, prompt: HandoffText }),
);
export const OpenHandoff = decode.tagged("kind", {
  draft: exact(
    struct({ kind: oneOf(["draft"]), ...machine, id, workspaceId, prompt: HandoffText, grant: Offer, expiresAt: at }),
  ),
  thread: exact(struct({ kind: oneOf(["thread"]), id, workspaceId, threadId })),
});
export type OpenHandoff = decode.Of<typeof OpenHandoff>;
