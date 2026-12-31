/** UI-1755, UI-1756, UI-1760. A fragment only selects a record on the other origin after its own login. */
import { decode } from "@omfp/core";
import { HandoffId, HandoffIndex, HandoffRef, MachineOrigin, OpenHandoff, type ThreadSummary } from "@omfp/protocol";

export function canReceiveNote(thread: ThreadSummary, workspaceId: string, sourceId?: string) {
  return (
    thread.id !== sourceId &&
    thread.workspaceId === workspaceId &&
    thread.archivedAt == null &&
    !thread.readOnly &&
    thread.swarmId === undefined &&
    !thread.ephemeral
  );
}

export function sameDraft(value: unknown, previous: Extract<OpenHandoff, { kind: "draft" }>) {
  const next = decode.decodeOrUndefined(OpenHandoff, value);
  return (
    next?.kind === "draft" &&
    next.id === previous.id &&
    next.grant === previous.grant &&
    next.workspaceId === previous.workspaceId &&
    next.node === previous.node &&
    next.project === previous.project &&
    next.origin === previous.origin &&
    next.prompt === previous.prompt &&
    next.expiresAt === previous.expiresAt
  );
}

export function pairedChats(raw: unknown) {
  const result = decode.decodeOrUndefined(HandoffIndex, raw);
  if (result && new Set(result.targets.map((t) => t.offer)).size === result.targets.length) return result;
  return undefined;
}
export function handoffAddress(origin: string, id: string) {
  return `${MachineOrigin(origin)}/#handoff=${HandoffId(id)}`;
}
export function receivedHandoff(value: unknown, id: string) {
  return decode.decodeOrUndefined(HandoffRef, value)?.id === id;
}
