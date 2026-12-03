/**
 * Types of the UI ↔ daemon protocol (docs/specs-next/03-protocol.md).
 *
 * - `generated.ts`: params, results, DTOs, topic events and errors, maintained by hand since the cutover to the
 *   TypeScript daemon, with the `Methods` table (method name → params and result types).
 * - `envelope.ts`: request, response, event, `resync_required` and transient frames.
 * - `topic.ts`: topic names.
 */

export * from "./envelope.ts";
export * from "./generated.ts";
export * from "./topic.ts";
