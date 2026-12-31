/** The public part of a native profile (DMN-1733). A label carries no permission or credential. */
import { decode } from "@omfp/core";

const { str, bool, oneOf, where, struct } = decode;
export const ProfileName = where(str, (value) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(value));
/** A thread tool list admits exact names only. It never interprets Pi patterns or modifiers (AGT-500). */
export function isThreadToolName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(value);
}

/** PRT-401. A deleted source can still have a title in the saved origin of a fork. */
export const ForkOrigin = struct({ threadId: str, title: str, entryId: decode.maybe(str), message: decode.maybe(str) });
export type ForkOrigin = Readonly<decode.Of<typeof ForkOrigin>>;

/** PRT-656. A profile that cannot attest its login must never masquerade as an enrolled seat. */
export const HarnessKind = oneOf(["claude", "codex", "antigravity"]);
export const HarnessAccess = oneOf(["supervised", "full"]);
export const HarnessTools = oneOf(["native", "omfp"]);
export const HarnessIdentity = where(
  struct({
    id: ProfileName,
    kind: HarnessKind,
    node: ProfileName,
    account: ProfileName,
    access: HarnessAccess,
    tools: HarnessTools,
    checksLogin: bool,
  }),
  ({ kind, checksLogin }) => kind !== "antigravity" || !checksLogin,
);
export type HarnessIdentity = Readonly<decode.Of<typeof HarnessIdentity>>;
/** DMN-1752. Configuration and window links use the same canonical origin, without a path, login or fragment. */
export const MachineOrigin = where(str, (s) => {
  if (s.length > 4096) return false;
  try {
    const u = new URL(s);
    return (
      u.origin === s &&
      (u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(u.hostname)))
    );
  } catch {
    return false;
  }
});

export const Offer = where(str, (s) => /^[0-9a-f]{64}$/.test(s));
export const HarnessOption = struct({
  identity: HarnessIdentity,
  offer: Offer,
  busy: decode.optional(bool),
  staging: decode.optional(bool),
});
export type HarnessOption = Readonly<decode.Of<typeof HarnessOption>>;
/** The native CLI's model id, without an OMFP provider prefix (PRT-732, PRT-748). */
export const NativeModelId = where(str, (s) => /^[A-Za-z0-9][\w.:/@[\]-]{0,127}$/.test(s));
/** An explicit default carries an exact native model. A manual selection omits this field (PRT-748). */
export const DefaultSelection = oneOf(["auto", "pinned"]);
export type DefaultSelection = decode.Of<typeof DefaultSelection>;
/** Only the local default's included allowance goes to a window. A missing reading is never unlimited. */
const Frontier = decode.tagged("kind", {
  auto: decode.exact(
    struct({
      kind: oneOf(["auto"]),
      model: NativeModelId,
      remaining: where(decode.num, (n) => n > 0 && n <= 100),
    }),
  ),
  choose: decode.exact(struct({ kind: oneOf(["choose"]) })),
});
export const HarnessCatalog = struct({
  defaultSwarmAccess: decode.optional(HarnessAccess),
  /** The offer a new chat starts on (PRT-730). */
  defaultOffer: decode.optional(Offer),
  /** PRT-748. When present, apply this policy before the legacy account default. */
  frontier: decode.optional(Frontier),
  profiles: decode.bounded(HarnessOption, 64),
  unavailable: decode.optional(where(decode.int, (n) => n >= 0 && n <= 32)),
});
export type HarnessCatalog = decode.Of<typeof HarnessCatalog>;

export const HandoffText = where(str, (s) => s.length <= 65536 && s.trim() !== "" && !s.includes("\0"));

/** PRT-648, PRT-691. A fresh conversation, never the source's credentials. `context: "chat"` gives it the whole chat. */
export const Destination = (raw: unknown) => (raw === "pi" ? "pi" : Offer(raw));
export const Handoff = decode.exact(
  struct({
    workspaceId: ProfileName,
    sourceThreadId: ProfileName,
    offer: Destination,
    access: HarnessAccess,
    prompt: HandoffText,
    context: decode.optional(oneOf(["chat"])),
  }),
);
export type Handoff = decode.Of<typeof Handoff>;
