/** Replay helpers for using recorded thread fixtures in the app's conversation view models and widgets. */

import { replay, type ThreadEvent, type ThreadState } from "@omfp/core";
import type { FileCandidates, ThreadSummary } from "@omfp/protocol";
import { type FixtureName, fixtureEvents } from "../../../../../test/thread-fixtures.ts";

export { type FixtureName, fixtureEvents };

/** The events before the first one `stop` accepts (all of them when none does). */
export function eventsUntil(name: FixtureName, stop: (event: ThreadEvent) => boolean): ThreadEvent[] {
  const events = fixtureEvents(name);
  const end = events.findIndex(stop);
  return end === -1 ? events : events.slice(0, end);
}

/** The state after the whole fixture. */
export function fixture(name: FixtureName): ThreadState {
  return replay(fixtureEvents(name));
}

/** The state after the events before the first one `stop` accepts. */
export function fixtureUntil(name: FixtureName, stop: (event: ThreadEvent) => boolean): ThreadState {
  return replay(eventsUntil(name, stop));
}

/** The state after the fixture's first `count` events. */
export function fixturePrefix(name: FixtureName, count: number): ThreadState {
  return replay(fixtureEvents(name).slice(0, count));
}

/** A pi event of type `type` (and, for `message_update`, assistant event `delta`), or a daemon event of kind `type`. */
export function isEvent(type: string, delta?: string): (event: ThreadEvent) => boolean {
  return (event) => {
    if (event.kind !== "pi") {
      return event.kind === type;
    }
    if (event.event.type !== type) {
      return false;
    }
    return (
      delta === undefined || (event.event.type === "message_update" && event.event.assistantMessageEvent.type === delta)
    );
  };
}

/** The `tool_execution_end` event of call `toolCallId`. */
export function isToolEnd(toolCallId: string): (event: ThreadEvent) => boolean {
  return (event) =>
    event.kind === "pi" && event.event.type === "tool_execution_end" && event.event.toolCallId === toolCallId;
}

/** A thread summary for the index. */
export function summary(id: string, settled = true): ThreadSummary {
  return {
    id,
    title: id,
    titleSource: "set",
    workspaceId: "01W",
    process: { state: "running" },
    settled,
    needsAttention: false,
    provenance: { createdBy: { kind: "user" }, client: "test" },
    createdAt: 1,
    updatedAt: 1,
    position: 0,
  };
}

/** A `workspaces.find_file { fuzzy: true }` answer naming `paths`, best first (UI-732). */
export function candidates(...paths: string[]): FileCandidates {
  return { candidates: paths.map((path) => ({ path, match: "fuzzy" })) };
}
