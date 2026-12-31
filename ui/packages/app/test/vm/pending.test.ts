import { describe, expect, test } from "bun:test";
import { replay, type ThreadEvent, type ThreadState } from "@omfp/core";
import { landedIds, type PendingPrompt, pendingPrompt, settlePending, unlanded } from "../../src/vm/pending.ts";

const said = (role: "user" | "assistant", content: string): ThreadEvent =>
  ({ kind: "pi", event: { type: "message_end", message: { role, content, timestamp: 1 } } }) as ThreadEvent;
const chips = (followUp: string[]): ThreadEvent =>
  ({ kind: "pi", event: { type: "queue_update", steering: [], followUp } }) as ThreadEvent;
const send = (state: ThreadState, id: string, text: string, queued = false) =>
  pendingPrompt(state, { id, text, images: [], queued });
const ids = (state: ThreadState, pending: readonly PendingPrompt[]) => unlanded(state, pending).map(({ id }) => id);

/** Every order of `steps` that keeps each step after the one named in its `after`. */
function orders<T extends { key: string; after?: string }>(steps: readonly T[], done: readonly T[] = []): T[][] {
  if (steps.length === 0) return [[...done]];
  return steps
    .filter(({ after }) => after === undefined || done.some(({ key }) => key === after))
    .flatMap((step) =>
      orders(
        steps.filter((other) => other !== step),
        [...done, step],
      ),
    );
}

describe("pending messages", () => {
  // spec: UI-1979
  test.each([
    ["different", ["one", "two"]],
    ["equal", ["same", "same"]],
  ])("two %s texts each show once in every order of sends, replies and messages", (_, texts) => {
    const all = orders([
      { key: "send0" },
      { key: "send1", after: "send0" },
      { key: "reply0", after: "send0" },
      { key: "reply1", after: "send1" },
      { key: "message0", after: "send0" },
      { key: "message1", after: "send1" },
    ]).filter((order) => {
      const at = (key: string) => order.findIndex((step) => step.key === key);
      return at("message0") < at("message1");
    });
    expect(all.length).toBeGreaterThan(20);
    for (const order of all) {
      const events: ThreadEvent[] = [said("user", "same"), said("assistant", "earlier")];
      let pending: readonly PendingPrompt[] = [];
      const sent: string[] = [];
      for (const { key } of order) {
        const index = Number(key.at(-1));
        const text = texts[index] ?? "";
        if (key.startsWith("send")) {
          pending = [...pending, send(replay(events), key, text)];
          sent.push(text);
        } else if (key.startsWith("reply")) pending = settlePending(pending, `send${index}`, "accepted");
        else events.push(said("user", text));
        const state = replay(events);
        const landed = state.transcript.slice(2).map(({ message }) => String(message.content));
        const shown = unlanded(state, pending).map((entry) => entry.text);
        const trace = `${order.map((step) => step.key).join(" ")} at ${key}`;
        expect([trace, ...[...landed, ...shown].sort()]).toEqual([trace, ...sent.toSorted()]);
      }
    }
  });

  // spec: UI-1979
  test("a refused, lost or handled message leaves only itself", () => {
    const state = replay([]);
    for (const result of ["refused", "unknown", "handled"] as const) {
      const pending = settlePending([send(state, "a", "same"), send(state, "b", "same")], "a", result);
      expect(ids(state, pending)).toEqual(["b"]);
    }
  });

  // spec: UI-2094
  test("only its own text shows that a lost message arrived, and an equal send waits for its own", () => {
    const start = replay([said("user", "same")]);
    const lost = settlePending([send(start, "a", "same"), send(start, "b", "same")], "a", "unknown");
    const landed = (events: ThreadEvent[]) => [...landedIds(replay([said("user", "same"), ...events]), lost)];
    expect(landed([])).toEqual([]);
    expect(landed([said("user", "Rewritten")])).toEqual([]);
    expect(landed([said("user", "same")])).toEqual(["a"]);
    expect(landed([said("user", "same"), said("user", "same")])).toEqual(["a", "b"]);
    expect(landed([chips(["same"])])).toEqual(["a"]);
  });

  // spec: UI-1979
  test("a rewritten message replaces its own send and never another one", () => {
    const start = replay([]);
    const both = settlePending([send(start, "a", "/review"), send(start, "b", "two")], "a", "accepted");
    expect(ids(replay([said("user", "two")]), both)).toEqual(["a"]);
    const rewritten = replay([said("user", "Review the change")]);
    expect(ids(rewritten, both)).toEqual(["b"]);
    expect(ids(rewritten, [send(start, "a", "/review")])).toEqual(["a"]);
  });

  // spec: UI-1979, UI-062
  test("a queued message gives way to its own chip, not to an equal one already there", () => {
    const before = [chips(["same"])];
    const pending = [send(replay(before), "a", "same", true)];
    expect(ids(replay(before), pending)).toEqual(["a"]);
    expect(ids(replay([chips(["same", "same"])]), pending)).toEqual([]);
    expect(ids(replay([chips([])]), settlePending(pending, "a", "accepted"))).toEqual([]);
  });
});
