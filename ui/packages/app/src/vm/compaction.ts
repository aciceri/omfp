/**
 * Compacting a thread's context on demand (UI-910, UI-911): `:compact`'s and `/compact`'s words are the focus of
 * pi's summary (`thread.compact`, pi's `AgentSession.compact`).
 */

import { isObject } from "../sdk/json.ts";

/** The size `thread.compact` reports (pi's `CompactionResult.tokensBefore`), when it is a positive number. */
export function tokensBefore(result: unknown): number | undefined {
  const before = isObject(result) ? result.tokensBefore : undefined;
  return typeof before === "number" && before > 0 ? before : undefined;
}
