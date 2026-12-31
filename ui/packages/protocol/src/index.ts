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

export * from "./envelope.ts";
export * from "./generated.ts";
export * from "./handoffs.ts";
export * from "./harness.ts";
export * from "./jobs.ts";
export * from "./methods.ts";
export * from "./overlay.ts";
export * from "./palette.ts";
export * from "./publication.ts";
export * from "./swarm.ts";
export * from "./topic.ts";
export * from "./views.ts";
