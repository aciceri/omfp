// pi extensions' `ctx.ui` dialogs as interactions of the thread (the thread host's `Dialogs`), with a fake host that
// records the events the host would send.

import { expect, test } from "bun:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { DialogRequest, ThreadEvent } from "@omfp/core";
import { EARLY_CANCEL_MS, WaitCancels } from "../../src/features/agents/wait.ts";
import type { ThreadHostContext } from "../../src/pi/feature.ts";
import { Cards, Dialogs } from "../../src/pi/features/tools/interactions.ts";

function host(events: ThreadEvent[]): ThreadHostContext {
  return { emit: (event: ThreadEvent) => events.push(event) } as unknown as ThreadHostContext;
}

/** The request of the last `interaction` event. */
function lastRequest(events: ThreadEvent[]): DialogRequest {
  const event = events.findLast((candidate) => candidate.kind === "interaction");
  if (event?.kind !== "interaction") throw new Error("no interaction");
  return event.request;
}

const resolution = { by: "client" as const, client: "test" };

// spec: AGT-344
test("ctx.ui select, confirm, input and editor become interactions answered by interaction.respond", async () => {
  const events: ThreadEvent[] = [];
  const dialogs = new Dialogs(host(events));
  const ui = dialogs.uiContext({ notify: () => {} } as unknown as ExtensionUIContext);

  const picked = ui.select("Pick", ["a", "b"]);
  const select = lastRequest(events);
  expect(select).toMatchObject({ method: "select", title: "Pick", options: ["a", "b"] });
  dialogs.respond({ interactionId: select.id, response: { value: "b" }, resolution });
  expect(await picked).toBe("b");
  expect(events.at(-1)).toEqual({ kind: "interaction_resolved", id: select.id, resolution });

  const confirmed = ui.confirm("Deploy?", "To production");
  dialogs.respond({ interactionId: lastRequest(events).id, response: { confirmed: true }, resolution });
  expect(await confirmed).toBe(true);

  const typed = ui.input("Name", "e.g. omfp");
  expect(lastRequest(events)).toMatchObject({ method: "input", placeholder: "e.g. omfp" });
  dialogs.respond({ interactionId: lastRequest(events).id, response: { cancelled: true }, resolution });
  expect(await typed).toBeUndefined();

  const edited = ui.editor("Message", "draft");
  expect(lastRequest(events)).toMatchObject({ method: "editor", prefill: "draft" });
  const editorId = lastRequest(events).id;
  dialogs.respond({ interactionId: editorId, response: { value: "final" }, resolution });
  expect(await edited).toBe("final");
  expect(() => dialogs.respond({ interactionId: editorId, response: { value: "late" }, resolution })).toThrow(
    "no longer pending",
  );
});

// spec: AGT-344
test("an aborted or timed-out dialog is withdrawn with interaction_cancelled", async () => {
  const events: ThreadEvent[] = [];
  const dialogs = new Dialogs(host(events));
  const ui = dialogs.uiContext({} as ExtensionUIContext);
  const controller = new AbortController();
  const confirmed = ui.confirm("Sure?", "Really", { signal: controller.signal });
  const id = lastRequest(events).id;
  controller.abort();
  expect(await confirmed).toBe(false);
  expect(events.at(-1)).toEqual({ kind: "interaction_cancelled", id });
  // A timeout of 0 ms withdraws it on the next tick.
  const picked = ui.select("Pick", ["a"], { timeout: 0 });
  expect(lastRequest(events)).toMatchObject({ method: "select", timeout: 0 });
  expect(await picked).toBeUndefined();
  expect(events.at(-1)?.kind).toBe("interaction_cancelled");
});

// spec: AGT-346
test("a card wait whose call was aborted before it began ends at once and waits for no answer", async () => {
  const cards = new Cards();
  const controller = new AbortController();
  controller.abort();
  expect(await cards.wait("call_1", controller.signal, undefined)).toBeUndefined();
  expect(() => cards.answer({ toolCallId: "call_1", answer: { kind: "cancel" } })).toThrow("no omfp_card call");
  // An abort during the wait ends it too, and the card no longer waits.
  const live = new AbortController();
  const waiting = cards.wait("call_2", live.signal, undefined);
  live.abort();
  expect(await waiting).toBeUndefined();
  expect(() => cards.answer({ toolCallId: "call_2", answer: { kind: "cancel" } })).toThrow("no omfp_card call");
});

// spec: AGT-345
test("a thread wait's cancel ends it whether it arrives before or during the wait", () => {
  const cancels = new WaitCancels();
  let ended = 0;
  const during = cancels.register("thread-a", "w1", () => ended++);
  expect(during.cancelled).toBe(false);
  cancels.cancel("thread-a", "w1");
  expect(ended).toBe(1);
  during.forget();
  cancels.cancel("thread-a", "w2");
  expect(cancels.register("thread-a", "w2", () => ended++).cancelled).toBe(true);
  // Another thread's wait of the same id is not touched.
  const other = cancels.register("thread-b", "w1", () => ended++);
  cancels.cancel("thread-a", "w1");
  expect(other.cancelled).toBe(false);
  expect(ended).toBe(1);
});

// spec: AGT-345
test("a cancel for a wait that already answered expires instead of staying", () => {
  let now = 0;
  const cancels = new WaitCancels(() => now);
  const wait = cancels.register("thread-a", "w1", () => {});
  wait.forget();
  cancels.cancel("thread-a", "w1");
  expect(cancels.pending).toBe(1);
  now += EARLY_CANCEL_MS + 1;
  cancels.cancel("thread-a", "w2");
  expect(cancels.pending).toBe(1);
  // A wait arriving after its cancel expired runs normally.
  now += EARLY_CANCEL_MS + 1;
  expect(cancels.register("thread-a", "w2", () => {}).cancelled).toBe(false);
  expect(cancels.pending).toBe(0);
});
