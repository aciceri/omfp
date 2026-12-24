/** A task can wait for an earlier sibling, never an ancestor that is waiting for it (PRT-640). */
import { decode } from "@omfp/core";
import { HarnessAccess, Offer, ProfileName } from "./harness.ts";

const { bounded, exact, int, optional, str, struct, where } = decode;
export const SwarmVersion: decode.Decoder<1> = (raw) => (raw === 1 ? 1 : decode.fail());
export const SwarmDepth = where(int, (n) => n >= 0 && n <= 8);
export const SwarmSlots = where(int, (n) => n > 0 && n <= 32);
export const SwarmRetries = where(int, (n) => n >= 0 && n <= 3);
export const SwarmWorkspace = where(str, (s) => /^[a-f0-9]{26}$/.test(s));
export const SwarmGoal = where(str, (s) => s.length <= 8192 && s.trim().length > 0 && !s.includes("\0"));
export const SwarmTask = exact(
  struct({
    id: ProfileName,
    goal: SwarmGoal,
    on: optional(ProfileName),
    parent: optional(ProfileName),
    after: optional(bounded(ProfileName, 16)),
  }),
);
export type SwarmTask = decode.Of<typeof SwarmTask>;
const seat = exact(struct({ name: ProfileName, offer: (raw: unknown) => (raw === "pi" ? "pi" : Offer(raw)) }));

/** A single pass proves one tree with a topological order, including the implicit wait for all children. */
export function validTasks(
  tasks: readonly SwarmTask[],
  depth: number,
  pool: readonly { readonly name: string }[],
): boolean {
  const names = new Set(pool.map((p) => p.name));
  if (names.size !== pool.length || tasks.length === 0 || tasks.length > 64) return false;
  const levels = new Map<string, { parent: string | undefined; level: number }>();
  for (const { id, parent, on, after = [] } of tasks) {
    if (levels.has(id) || (on !== undefined && !names.has(on))) return false;
    if (parent === undefined) {
      if (levels.size > 0 || after.length) return false;
      levels.set(id, { parent, level: 0 });
    } else {
      const prior = levels.get(parent);
      if (!prior || prior.level >= depth || new Set(after).size !== after.length) return false;
      if (after.some((key) => levels.get(key)?.parent !== parent)) return false;
      levels.set(id, { parent, level: prior.level + 1 });
    }
  }
  return true;
}

export const SwarmPlan = where(
  exact(
    struct({
      version: SwarmVersion,
      requestId: ProfileName,
      workspaceId: SwarmWorkspace,
      access: HarnessAccess,
      slots: SwarmSlots,
      depth: SwarmDepth,
      retries: SwarmRetries,
      pool: bounded(seat, 32, 1),
      tasks: bounded(SwarmTask, 64, 1),
    }),
  ),
  ({ tasks, depth, pool }) => new Set(pool.map((p) => p.offer)).size === pool.length && validTasks(tasks, depth, pool),
);
export type SwarmPlan = decode.Of<typeof SwarmPlan>;
