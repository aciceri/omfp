/**
 * Types of the UI ↔ daemon protocol (docs/specs/03-protocol.md).
 *
 * - `generated.ts`: params, results, DTOs, topic events and errors, maintained by hand since the cutover to the
 *   TypeScript daemon, with the `Methods` table (method name → params and result types).
 * - `methods.ts`: every method's name and one-line description, the one list of the names.
 * - `envelope.ts`: request, response, event, `resync_required` and transient frames.
 * - `topic.ts`: topic names.
 * - `views.ts`: the reducer of a `views/<id>` topic.
 */

import type { RemoteWorkspaceIndex, ThreadSummary } from "./generated.ts";

export * from "./envelope.ts";
export * from "./generated.ts";
export * from "./methods.ts";
export * from "./topic.ts";
export * from "./views.ts";

/** Place imports in the daemon's local ordering without creating synthetic workspaces (PRT-636). */
export function sidebarIds(
  local: readonly string[],
  imports: readonly string[],
  positions: Readonly<Record<string, number>> = {},
): string[] {
  const ids = [...local];
  const slot = (method: string) => positions[method] ?? Number.MAX_SAFE_INTEGER;
  for (const method of [...imports].sort((a, b) => slot(a) - slot(b)))
    ids.splice(Math.min(ids.length, slot(method)), 0, method);
  return ids;
}

/** Identical limited projection for daemon polls and live peer updates (PRT-633, PRT-635). */
export function remoteThreads(threads: Iterable<ThreadSummary>, workspaceId: string): RemoteWorkspaceIndex["threads"] {
  return [...threads]
    .filter((t) => t.workspaceId === workspaceId && (!t.ephemeral || t.needsAttention))
    .sort((a, b) => a.position - b.position)
    .map(({ id, title, settled, needsAttention, updatedAt, archivedAt }) => ({
      ...(archivedAt == null ? {} : { archivedAt }),
      id,
      title,
      settled,
      needsAttention,
      updatedAt,
    }));
}
