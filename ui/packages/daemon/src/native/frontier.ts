/**
 * Rank the owner's local frontier models by remaining included allowance (DMN-2098, PRT-748).
 * The user host knows the plan meters. It names no launch commands and cannot grant a workspace access.
 */
import { decode } from "@omfp/core";
import { type HarnessCatalog, HarnessKind, NativeModelId, ProfileName } from "@omfp/protocol";
import type { CallContext, UserHost } from "../kernel/context.ts";
import type { NativeModels } from "./models.ts";
import type { LocalProfile } from "./profiles.ts";

const METHOD = "harnesses.allowances";
const MAX_AGE_MS = 5 * 60_000;
const { exact, struct, where, bounded, int, num } = decode;
const Reading = exact(
  struct({
    version: where(int, (v) => v === 1),
    at: where(int, (at) => at >= 0),
    models: bounded(
      exact(
        struct({
          profile: ProfileName,
          kind: HarnessKind,
          account: ProfileName,
          model: NativeModelId,
          remaining: where(num, (n) => n >= 0 && n <= 100),
        }),
      ),
      64,
    ),
  }),
);
type Reading = decode.Of<typeof Reading>;

/** Only the daemon-wide init file supplies readings. Never ask a workspace or accept one from a client. */
export async function planReading(user: UserHost, call: CallContext): Promise<Reading | null | undefined> {
  await user.ready();
  if (!user.registry.methods.some(({ name }) => name === METHOD)) return undefined;
  try {
    const raw = await user.call(METHOD, null, { client: call.client, window: call.connection });
    return decode.decodeOrUndefined(Reading, raw) ?? null;
  } catch {
    // The host may have stopped or thrown private diagnostics. The window can still choose an account.
    return null;
  }
}

type Defaults = Pick<HarnessCatalog, "defaultOffer" | "frontier">;
const manual = Object.freeze({ kind: "choose" } as const);

export function draftDefaults(
  reading: Reading | null | undefined,
  {
    offers,
    preferences,
    path,
  }: {
    readonly offers: readonly { readonly offer: string; readonly profile: LocalProfile }[];
    readonly preferences: readonly string[] | undefined;
    readonly path: string;
  },
  known: Pick<NativeModels, "peek">,
  now: number,
): Defaults {
  const first = offers[0]?.profile.binding.identity;
  if (!first || !preferences || !offers[0]) return reading === undefined ? {} : { frontier: manual };
  const legacy = { defaultOffer: offers[0].offer };
  if (reading === undefined) return legacy;
  const choose = Object.freeze({ ...legacy, frontier: manual });
  if (!reading || reading.at > now || now - reading.at > MAX_AGE_MS) return choose;

  const eligible = new Set(preferences);
  const byId = new Map(offers.map(({ profile }, rank) => [profile.binding.identity.id, { profile, rank }]));
  const seen = new Set<string>();
  let best: { rank: number; model: string; remaining: number } | undefined;
  for (const { profile: id, kind, account, model, remaining } of reading.models) {
    const key = `${id}:${model}`;
    if (seen.has(key)) return choose;
    seen.add(key);
    const row = byId.get(id);
    if (!row || !eligible.has(id) || remaining <= 0) continue;
    const { profile, rank } = row;
    const { identity } = profile.binding;
    if (
      kind !== identity.kind ||
      account !== identity.account ||
      identity.access !== first.access ||
      identity.tools !== first.tools ||
      identity.checksLogin !== first.checksLogin
    )
      continue;
    if (best && (remaining < best.remaining || (remaining === best.remaining && rank >= best.rank))) continue;
    const listed = known.peek(profile, path);
    if (listed && !listed.some((m) => m.id === model && m.provider === kind && !m.older)) continue;
    best = { rank, model, remaining };
  }
  const offer = best && offers[best.rank];
  if (!best || !offer) return choose;
  return Object.freeze({
    defaultOffer: offer.offer,
    frontier: Object.freeze({ kind: "auto", model: best.model, remaining: best.remaining }),
  });
}
