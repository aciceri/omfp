/** UI-2179, UI-023, UI-1971. Render the sidebar, header and composer together across a slow first send. */
import { afterEach, expect, test } from "bun:test";
import { CallError } from "@omfp/client";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import {
  DRAFT_CREATING,
  DRAFT_MESSAGE,
  DRAFT_THREAD,
  draftKey,
  ERRORS,
  FRAME_LAYOUT,
  SELECTED_THREAD,
  threadActions,
} from "../../src/sdk/index.ts";
import { ChatWidget } from "../../src/widgets/chat/index.ts";
import { HeaderWidget } from "../../src/widgets/header/index.ts";
import { ThreadsWidget } from "../../src/widgets/threads/index.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { renderWithHost } from "../support/host.tsx";

afterEach(cleanup);

const harness = {
  identity: {
    id: "Work",
    kind: "antigravity",
    node: "desk",
    account: "office",
    access: "full",
    tools: "omfp",
    checksLogin: false,
  },
  offer: "a".repeat(64),
} as const;
const message = {
  text: "check both",
  images: [],
  pastes: [],
  files: [{ name: "notes.pdf", path: "/data/uploads/1/notes.pdf", size: 100 }],
};

function start(native = true) {
  const view = renderWithHost(
    <>
      <ThreadsWidget />
      <HeaderWidget />
      <ChatWidget />
    </>,
  );
  const { host, client, flush } = view;
  const actions = threadActions(host);
  client.connected();
  client.index({ workspaces: [workspace("w1"), workspace("w2")], threads: [thread("old", "older", "w1")] });
  client.thread("old", []);
  flush();
  act(() => {
    actions.openDraft("w1");
    host.window.set(DRAFT_THREAD, native ? { workspaceId: "w1", harness } : { workspaceId: "w1", pi: true });
    host.window.set(DRAFT_MESSAGE, message);
  });
  const field = screen.getByTestId<HTMLTextAreaElement>("composer-input");
  field.focus();
  fireEvent.keyDown(field, { key: "Enter" });
  const method: "harnesses.create" | "threads.create" = native ? "harnesses.create" : "threads.create";
  const call = client.callsTo(method)[0];
  if (!call) throw new Error("The test composer did not submit its first message.");
  const created = thread("mine", "", "w1", native ? { harness: harness.identity } : {});
  const publish = (summary = created) => {
    client.indexEvents({ kind: "thread_upserted", thread: summary });
    flush();
  };
  return { ...view, actions, method, call, created, publish };
}

function rows() {
  return Array.from(
    document.querySelectorAll<HTMLElement>('[data-testid="draft-thread"], [data-testid="thread-row"]'),
    (row) => `${row.dataset.threadId ?? "draft"}${row.getAttribute("aria-current") === "true" ? "*" : ""}`,
  ).sort();
}

// Bounded replays of startup.qnt. Each run starts with a real submit. An indistinguishable
// sibling arrives first. Vary when the next paint runs, where the user goes and how the call ends.
const histories = (["queued", "painted"] as const).flatMap((frame) =>
  (["stay", "away", "back"] as const).flatMap((visit) =>
    (["accept", "refuse", "rollback", "lost", "accept-removed", "refuse-removed"] as const).map((reply) =>
      Object.freeze({ frame, visit, reply }),
    ),
  ),
);

// spec: UI-2179, UI-2181, UI-2182, UI-1749, UI-1968, UI-1969, UI-1971, UI-1973, UI-1975, UI-012
test.each(histories)("one first send across %p", async ({ frame, visit, reply }) => {
  const { call, client, host, actions, created, publish, flush } = start();
  const check = (primary: "mine" | "draft", away: boolean, review = false) => {
    const expected = [primary, "old", "twin"];
    // When the reply is lost, the review draft can coexist with an unconfirmed delivery.
    if (review) expected.push("mine");
    const selected = away ? "old" : primary;
    expect(rows()).toEqual(expected.map((id) => (id === selected ? `${id}*` : id)).sort());
    expect(screen.queryAllByTestId("header-empty")).toHaveLength(0);
    expect(client.callsTo("harnesses.create")).toHaveLength(1);
    expect(client.callsTo("thread.prompt")).toHaveLength(0);
  };
  const pending = (primary: "mine" | "draft", away: boolean) => {
    check(primary, away);
    expect(screen.getByTestId("composer-input")).toHaveProperty("readOnly", !away);
    expect(screen.getByTestId("composer-input")).toHaveProperty("value", away ? "" : message.text);
    expect(screen.getByTestId("send-status").textContent).toBe(away ? "" : "Starting thread…");
  };
  publish({ ...created, id: "twin" });
  pending("draft", false);
  act(() => call.onThreadStart?.(created.id));
  pending("draft", false);
  if (visit !== "stay") act(() => actions.select("old"));
  client.indexEvents({ kind: "thread_upserted", thread: created });
  client.thread(created.id, []);
  pending("draft", visit !== "stay");
  if (frame === "painted") {
    flush();
    pending("mine", visit !== "stay");
  }
  if (visit === "back") act(() => actions.openDraft("w1"));
  pending(frame === "painted" ? "mine" : "draft", visit === "away");
  const typing = reply === "accept" && visit !== "away";
  if (typing) expect(document.activeElement === screen.getByTestId("composer-input")).toBe(true);

  const removed = reply === "accept-removed" || reply === "refuse-removed";
  const remove = () => client.indexEvents({ kind: "thread_removed", threadId: created.id });
  if (reply === "rollback") remove();
  if (removed && frame === "painted") {
    remove();
    flush();
    pending("draft", visit === "away");
  }
  await act(async () => {
    switch (reply) {
      case "accept":
      case "accept-removed":
        return call.resolve(created);
      case "refuse":
      case "refuse-removed":
        return call.reject(
          new CallError({
            kind: "daemon",
            error: { code: "omp_error", message: "refused", details: { threadId: created.id } },
          }),
        );
      case "rollback":
        return call.reject(
          new CallError({
            kind: "daemon",
            error: { code: "thread_failed", message: "No thread started." },
          }),
        );
      case "lost":
        return call.reject(new CallError({ kind: "connection_lost" }));
    }
  });
  if (removed && frame === "queued") remove();
  const survivor = reply === "accept" || reply === "refuse";
  const primary = survivor ? "mine" : "draft";
  // A queued upsert or removal joins the scheduled frame. Until then the old presentation is still whole.
  const onScreen = frame === "painted" && reply !== "lost" && !removed ? "mine" : "draft";
  check(onScreen, visit === "away", reply === "lost" && frame === "painted");
  await act(async () => host.frames.commit());
  check(primary, visit === "away", reply === "lost");
  expect(host.window.get(DRAFT_CREATING)).toBe(false);
  expect(host.window.get(DRAFT_MESSAGE).text).toBe(survivor ? "" : message.text);
  expect(host.window.get(draftKey("mine")).text).toBe(reply === "refuse" ? message.text : "");
  expect(host.window.get(draftKey("twin")).text).toBe("");
  if (typing) expect(document.activeElement === screen.getByTestId("composer-input")).toBe(true);
  if (visit === "away") act(() => (survivor ? actions.select("mine") : actions.openDraft("w1")));
  expect(screen.getByTestId("composer-input")).toHaveProperty("readOnly", false);
  expect(screen.getByTestId("composer-input")).toHaveProperty("value", reply === "accept" ? "" : message.text);
  const notice = screen.getByTestId("send-status").textContent;
  expect(notice === "Sent").toBe(reply === "accept");
  expect(notice?.includes("may have been sent")).toBe(reply === "lost" || reply === "refuse-removed");
  expect(notice?.includes("was accepted")).toBe(reply === "accept-removed");
});

// spec: UI-2179, UI-023, UI-1968, UI-1973
test.each([true, false])("one selected row throughout an index-first start (native %p)", async (native) => {
  const { client, call, created, publish, flush, method, host } = start(native);
  expect(rows()).toEqual(["draft*", "old"]);
  act(() => call.onThreadStart?.(created.id));
  expect(rows()).toEqual(["draft*", "old"]);
  publish();
  expect(rows()).toEqual(["mine*", "old"]);
  expect(screen.getByTestId("send-status").textContent).toBe("Starting thread…");
  expect(screen.getByTestId("composer-input")).toHaveProperty("readOnly", true);
  expect(screen.getByTestId("composer-input")).toHaveProperty("value", message.text);
  expect(screen.getByText("notes.pdf")).toBeDefined();
  client.thread(created.id, []);
  flush();
  fireEvent.keyDown(screen.getByTestId("composer-input"), { key: "Enter" });
  expect(client.callsTo(method)).toHaveLength(1);
  expect(client.callsTo("thread.prompt")).toHaveLength(0);
  await act(async () => call.resolve(created));
  expect(rows()).toEqual(["mine*", "old"]);
  expect(host.window.get(DRAFT_CREATING)).toBe(false);
  expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
  expect(screen.getByTestId("send-status").textContent).toBe("Sent");
  expect(screen.getByTestId("composer-input")).toHaveProperty("value", "");
  expect(document.activeElement === screen.getByTestId("composer-input")).toBe(true);
});

// spec: UI-2179, UI-1973, UI-012
test("a receipt racing the next paint leaves no gap and cannot flush another chat early", async () => {
  const { client, call, created, host } = start();
  act(() => call.onThreadStart?.(created.id));
  const before = host.frames.getSnapshot();
  client.threadEvents("old", { kind: "pi", event: { type: "agent_start" } });
  client.indexEvents({ kind: "thread_upserted", thread: created });
  await act(async () => call.resolve(created));
  expect(host.frames.getSnapshot().frame).toBe(before.frame);
  expect(rows()).toEqual(["draft*", "old"]);
  expect(screen.queryAllByTestId("header-empty")).toHaveLength(0);
  client.threadEvents("old", { kind: "pi", event: { type: "agent_settled", aborted: false } });
  await act(async () => host.frames.commit());
  expect(host.frames.getSnapshot().frame).toBe(before.frame + 1);
  expect(rows()).toEqual(["mine*", "old"]);
  expect(screen.queryAllByTestId("header-empty")).toHaveLength(0);
  expect(screen.getByTestId("thread-loading").textContent).toContain("Sent");
});

// spec: UI-2179, UI-1973, UI-2182
test.each(["before receipt", "before transcript"] as const)(
  "moving to a phone layout %s cancels desktop typing focus",
  async (when) => {
    const { client, host, call, created, publish, flush } = start();
    act(() => call.onThreadStart?.(created.id));
    publish();
    expect(document.activeElement === screen.getByTestId("composer-input")).toBe(true);
    const phone = () => act(() => host.window.set(FRAME_LAYOUT, "mobile"));
    if (when === "before receipt") phone();
    await act(async () => call.resolve(created));
    expect(screen.getByTestId("thread-loading").textContent).toContain("Sent");
    if (when === "before transcript") phone();
    client.thread(created.id, []);
    flush();
    expect(document.activeElement === screen.getByTestId("composer-input")).toBe(false);
    act(() => host.window.set(FRAME_LAYOUT, "wide"));
    expect(document.activeElement === screen.getByTestId("composer-input")).toBe(false);
  },
);

// spec: UI-2179, UI-1971, UI-1973, UI-2182
test("a first receipt respects a later focus choice after the draft reopens", async () => {
  const { client, actions, call, created, publish, flush } = start();
  act(() => call.onThreadStart?.(created.id));
  publish();
  act(() => actions.select("old"));
  act(() => actions.openDraft("w1"));
  const field = screen.getByTestId("composer-input");
  expect(document.activeElement === field).toBe(true);
  act(() => field.blur());
  await act(async () => call.resolve(created));
  client.thread(created.id, []);
  flush();
  expect(rows()).toEqual(["mine*", "old"]);
  expect(document.activeElement === screen.getByTestId("composer-input")).toBe(false);
});

// spec: UI-2179, UI-1973, UI-2182
test("closing a filter while the first transcript loads does not revive typing focus", async () => {
  const { client, call, created, publish, flush } = start();
  act(() => call.onThreadStart?.(created.id));
  publish();
  await act(async () => call.resolve(created));
  expect(screen.getByTestId("thread-loading").textContent).toContain("Sent");
  const filter = screen.getByTestId("thread-filter");
  act(() => filter.focus());
  expect(document.activeElement === filter).toBe(true);
  act(() => filter.blur());
  expect(document.activeElement === document.body).toBe(true);
  client.thread(created.id, []);
  flush();
  expect(screen.getByTestId("send-status").textContent).toBe("Sent");
  expect(document.activeElement === screen.getByTestId("composer-input")).toBe(false);
});

// spec: UI-2179, UI-1970, UI-1971, UI-012
test("discard between a receipt and the next frame releases only the old send", async () => {
  const { client, host, actions, call, created } = start();
  act(() => call.onThreadStart?.(created.id));
  client.indexEvents({ kind: "thread_upserted", thread: created });
  await act(async () => call.resolve(created));
  expect(rows()).toEqual(["draft*", "old"]);
  expect(host.window.get(DRAFT_CREATING)).toBe(true);
  act(() => {
    actions.discardDraft();
    actions.openDraft("w1");
    host.window.set(DRAFT_THREAD, { workspaceId: "w1", harness });
    host.window.set(DRAFT_MESSAGE, { ...message, text: "second message" });
  });
  fireEvent.keyDown(screen.getByTestId("composer-input"), { key: "Enter" });
  const second = client.callsTo("harnesses.create")[1];
  if (!second) throw new Error("Discarding a send before the frame must allow a new draft to start.");
  await act(async () => host.frames.commit());
  expect(rows()).toEqual(["draft*", "mine", "old"]);
  expect(host.window.get(DRAFT_CREATING)).toBe(true);
  expect(screen.getByTestId("composer-input")).toHaveProperty("value", "second message");
  expect(screen.getByTestId("send-status").textContent).toBe("Starting thread…");
  const next = { ...created, id: "next" };
  act(() => second.onThreadStart?.(next.id));
  client.indexEvents({ kind: "thread_upserted", thread: next });
  await act(async () => host.frames.commit());
  await act(async () => second.resolve(next));
  expect(rows()).toEqual(["mine", "next*", "old"]);
  expect(host.window.get(DRAFT_CREATING)).toBe(false);
});

// spec: UI-1749, UI-2179, UI-1971, UI-1975, UI-2181
test.each(["accepted", "refused"] as const)(
  "a row removed before the next frame cannot take the draft (%s)",
  async (reply) => {
    const { client, host, call, created } = start();
    act(() => call.onThreadStart?.(created.id));
    client.indexEvents({ kind: "thread_upserted", thread: created });
    await act(async () => {
      if (reply === "accepted") return call.resolve(created);
      return call.reject(
        new CallError({
          kind: "daemon",
          error: { code: "omp_error", message: "refused", details: { threadId: created.id } },
        }),
      );
    });
    client.indexEvents({ kind: "thread_removed", threadId: created.id });
    await act(async () => host.frames.commit());
    expect(rows()).toEqual(["draft*", "old"]);
    expect(host.window.get(SELECTED_THREAD)).toBeUndefined();
    expect(host.window.get(DRAFT_MESSAGE)).toEqual(message);
    expect(host.window.get(draftKey(created.id)).text).toBe("");
    expect(host.window.get(DRAFT_CREATING)).toBe(false);
    expect(screen.getByTestId("composer-input")).toHaveProperty("value", message.text);
    if (reply === "accepted") {
      expect(host.window.get(ERRORS).at(-1)?.text).toMatch(/accepted.+check.+before sending again/i);
      expect(screen.getByTestId("send-status").textContent).toContain("was accepted");
      fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "new work" } });
      expect(screen.getByTestId("send-status").textContent).toBe("");
    }
    expect(client.callsTo("harnesses.create")).toHaveLength(1);
    expect(client.callsTo("thread.prompt")).toHaveLength(0);
  },
);

// spec: UI-1749, UI-2179, UI-1971, UI-2181
test("a late acceptance cannot select a thread already removed from the screen", async () => {
  const { client, host, call, created, publish, flush } = start();
  act(() => call.onThreadStart?.(created.id));
  publish();
  expect(rows()).toEqual(["mine*", "old"]);
  client.indexEvents({ kind: "thread_removed", threadId: created.id });
  flush();
  expect(rows()).toEqual(["draft*", "old"]);
  await act(async () => call.resolve(created));
  expect(rows()).toEqual(["draft*", "old"]);
  expect(host.window.get(DRAFT_MESSAGE)).toEqual(message);
  expect(host.window.get(ERRORS).at(-1)?.text).toMatch(/accepted.+check.+before sending again/i);
  expect(host.window.get(DRAFT_CREATING)).toBe(false);
});

// spec: UI-2179, UI-1970, UI-1971
test("returning during startup shows the same locked message and a late receipt respects navigation", async () => {
  const { client, call, created, publish, actions, host } = start();
  act(() => call.onThreadStart?.(created.id));
  publish();
  act(() => actions.select("old"));
  expect(screen.getByTestId("composer-input")).toHaveProperty("value", "");
  act(() => actions.openDraft("w2"));
  expect(host.window.get(SELECTED_THREAD)).toBe("old");
  act(() => actions.openDraft("w1"));
  expect(rows()).toEqual(["mine*", "old"]);
  expect(screen.getByTestId("composer-input")).toHaveProperty("value", message.text);
  expect(screen.getByTestId("composer-input")).toHaveProperty("readOnly", true);
  act(() => actions.select("old"));
  await act(async () => call.resolve(created));
  expect(rows()).toEqual(["mine", "old*"]);
  expect(client.callsTo("harnesses.create")).toHaveLength(1);
});

// spec: UI-2179, UI-1971, UI-1749
test("another identical creation and later navigation keep their own rows through refusal", async () => {
  const { call, created, publish, actions, host, client } = start();
  const other = { ...created, id: "other" };
  act(() => call.onThreadStart?.(created.id));
  publish(other);
  expect(rows()).toEqual(["draft*", "old", "other"]);
  act(() => actions.select("old"));
  publish();
  expect(rows()).toEqual(["mine", "old*", "other"]);
  act(() => host.window.set(draftKey(created.id), { text: "later", images: [], pastes: [] }));
  await act(async () =>
    call.reject(
      new CallError({
        kind: "daemon",
        error: { code: "omp_error", message: "refused", details: { threadId: created.id } },
      }),
    ),
  );
  expect(rows()).toEqual(["mine", "old*", "other"]);
  expect(host.window.get(draftKey(created.id)).text).toBe("check both\n\nlater");
  expect(host.window.get(draftKey(created.id)).files).toEqual(message.files);
  expect(host.window.get(draftKey(other.id)).text).toBe("");
  expect(client.callsTo("thread.prompt")).toHaveLength(0);
});

// spec: UI-2179, UI-023, UI-1971
test("a host rollback restores the original draft and unlocks the editor", async () => {
  const { client, call, created, publish, flush, host } = start();
  act(() => call.onThreadStart?.(created.id));
  publish();
  expect(rows()).toEqual(["mine*", "old"]);
  client.indexEvents({ kind: "thread_removed", threadId: created.id });
  flush();
  await act(async () =>
    call.reject(
      new CallError({
        kind: "daemon",
        error: { code: "thread_failed", message: "No thread started." },
      }),
    ),
  );
  expect(rows()).toEqual(["draft*", "old"]);
  expect(host.window.get(SELECTED_THREAD)).toBeUndefined();
  expect(host.window.get(DRAFT_MESSAGE)).toEqual(message);
  expect(host.window.get(DRAFT_THREAD)?.harness).toEqual(harness);
  expect(screen.getByTestId("composer-input")).toHaveProperty("readOnly", false);
  expect(screen.getByTestId("send-status").textContent).not.toContain("Sent");
});

// spec: UI-2179, UI-023, UI-012
test("rollback before the removal frame cannot show the failed row beside the restored draft", async () => {
  const { client, call, created, publish, host } = start();
  act(() => call.onThreadStart?.(created.id));
  publish();
  const before = host.frames.getSnapshot();
  client.indexEvents({ kind: "thread_removed", threadId: created.id });
  await act(async () =>
    call.reject(
      new CallError({
        kind: "daemon",
        error: { code: "thread_failed", message: "No thread started." },
      }),
    ),
  );
  expect(host.frames.getSnapshot().frame).toBe(before.frame);
  expect(rows()).toEqual(["mine*", "old"]);
  await act(async () => host.frames.commit());
  expect(rows()).toEqual(["draft*", "old"]);
  expect(screen.getByTestId("composer-input")).toHaveProperty("value", message.text);
});

// spec: UI-2179, UI-1970, UI-1971, UI-1975
test("discard releases only that draft and a late refusal cannot write or unlock its replacement", async () => {
  const { actions, client, call, created, host, publish } = start();
  act(() => call.onThreadStart?.(created.id));
  publish();
  act(() => {
    actions.discardDraft();
    actions.openDraft("w1");
    host.window.set(DRAFT_THREAD, { workspaceId: "w1", harness });
    host.window.set(DRAFT_MESSAGE, { ...message, text: "replacement" });
  });
  expect(screen.getByTestId("composer-input")).toHaveProperty("readOnly", false);
  fireEvent.keyDown(screen.getByTestId("composer-input"), { key: "Enter" });
  const replacement = client.callsTo("harnesses.create")[1];
  if (!replacement) throw new Error("The replacement draft could not start while its predecessor was outstanding.");
  const next = { ...created, id: "next" };
  act(() => replacement.onThreadStart?.(next.id));
  publish(next);
  await act(async () =>
    call.reject(
      new CallError({
        kind: "daemon",
        error: { code: "omp_error", message: "refused", details: { threadId: created.id } },
      }),
    ),
  );
  expect(rows()).toEqual(["mine", "next*", "old"]);
  expect(host.window.get(draftKey(created.id)).text).toBe("");
  expect(host.window.get(DRAFT_CREATING)).toBe(true);
  expect(screen.getByTestId("composer-input")).toHaveProperty("readOnly", true);
  expect(screen.getByTestId("composer-input")).toHaveProperty("value", "replacement");
  await act(async () => replacement.resolve(next));
  expect(rows()).toEqual(["mine", "next*", "old"]);
  expect(host.window.get(DRAFT_CREATING)).toBe(false);
});

// spec: UI-2179, UI-1749, UI-1975
test("a private notice cannot adopt a different account, even after a matching reply", async () => {
  const { host, call, publish, created } = start();
  const unexpected = { ...created, harness: { ...harness.identity, account: "other" } };
  act(() => call.onThreadStart?.(created.id));
  publish(unexpected);
  expect(rows()).toEqual(["draft*", "mine", "old"]);
  await act(async () => call.resolve(created));
  expect(host.window.get(DRAFT_MESSAGE)).toEqual(message);
  expect(host.window.get(draftKey(created.id)).text).toBe("");
  expect(screen.getByTestId("send-status").textContent).toContain("may have been sent");
});

// spec: UI-2179, UI-1749, UI-1975
test("a matching notice and receipt cannot adopt a thread that predates this submit", async () => {
  const { host, call } = start(false);
  const old = thread("old", "older", "w1");
  act(() => call.onThreadStart?.(old.id));
  expect(rows()).toEqual(["draft*", "old"]);
  await act(async () => call.resolve(old));
  expect(rows()).toEqual(["draft*", "old"]);
  expect(host.window.get(DRAFT_MESSAGE)).toEqual(message);
  expect(host.window.get(draftKey(old.id)).text).toBe("");
  expect(screen.getByTestId("send-status").textContent).toContain("may have been sent");
});

// spec: UI-2179, UI-1749, UI-1975
test("a refusal naming the other window's identical thread cannot redirect the message", async () => {
  const { host, call, publish, created } = start();
  act(() => call.onThreadStart?.(created.id));
  publish();
  publish({ ...created, id: "other" });
  await act(async () =>
    call.reject(
      new CallError({
        kind: "daemon",
        error: { code: "omp_error", message: "refused", details: { threadId: "other" } },
      }),
    ),
  );
  expect(rows()).toEqual(["draft*", "mine", "old", "other"]);
  expect(host.window.get(DRAFT_MESSAGE)).toEqual(message);
  expect(host.window.get(draftKey("other")).text).toBe("");
  expect(screen.getByTestId("send-status").textContent).toContain("may have been sent");
});

// spec: UI-2179, UI-1969, UI-1975
test("losing the reply after a provisional handoff retains the full message for review", async () => {
  const { host, client, call, publish, created } = start();
  act(() => call.onThreadStart?.(created.id));
  publish();
  await act(async () => call.reject(new CallError({ kind: "connection_lost" })));
  expect(host.window.get(DRAFT_MESSAGE)).toEqual(message);
  expect(host.window.get(DRAFT_CREATING)).toBe(false);
  expect(screen.getByTestId("send-status").textContent).toContain("may have been sent");
  expect(client.callsTo("harnesses.create")).toHaveLength(1);
  expect(client.callsTo("thread.prompt")).toHaveLength(0);
});
