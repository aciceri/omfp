/** L4: what window modules add to the chat composer (`omfp.composer(part)`, UI-1078, UI-2178) over a fake client. */

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  type ComposerPart,
  type ComposerPartProps,
  DRAFT_CREATING,
  DRAFT_MESSAGE,
  DRAFT_READS,
  type DraftPartProps,
  threadActions,
} from "../../../src/sdk/index.ts";
import { ChatWidget, ComposerWidget } from "../../../src/widgets/chat/index.ts";
import { folder, thread, workspace } from "../../support/fixtures.ts";
import { renderWithHost } from "../../support/host.tsx";
import { fixtureEvents } from "./fixtures.ts";
import { renderThread, THREAD } from "./harness.tsx";

afterEach(cleanup);

/** A part whose hold the test switches; its components name the thread and its message count, `drafts` holds what its
 * draft panel was given. */
function testPart(id: string) {
  const listeners = new Set<() => void>();
  const drafts: DraftPartProps[] = [];
  let held: string | undefined | null = null;
  const part: ComposerPart = {
    id,
    // biome-ignore lint/correctness/noComponentHookFactories: a test part, made once per test
    Panel: ({ threadId, state }: ComposerPartProps) => (
      <div data-testid={`${id}-panel`}>{`${threadId}:${state.transcript.length}`}</div>
    ),
    // biome-ignore lint/correctness/noComponentHookFactories: a test part, made once per test
    Button: ({ threadId }: ComposerPartProps) => (
      <button type="button" data-testid={`${id}-button`}>
        {threadId}
      </button>
    ),
    // biome-ignore lint/correctness/noComponentHookFactories: a test part, made once per test
    DraftPanel: (props: DraftPartProps) => {
      drafts.push(props);
      return <div data-testid={`${id}-draft-panel`} />;
    },
    // biome-ignore lint/correctness/noComponentHookFactories: a test part, made once per test
    DraftButton: ({ disabled }: DraftPartProps) => (
      <button type="button" data-testid={`${id}-draft-button`} disabled={disabled}>
        draft
      </button>
    ),
    holds: (threadId) => held !== null && held === threadId,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const hold = (threadId: string | undefined | null) =>
    act(() => {
      held = threadId;
      for (const listener of listeners) listener();
    });
  return { part, hold, drafts };
}

describe("composer parts", () => {
  // spec: UI-2196
  test("a composing part can block Start and direct creation without locking edits", async () => {
    const rendered = renderWithHost(<ChatWidget />);
    rendered.client.connected();
    rendered.client.index({ workspaces: [workspace("w1")], threads: [] });
    rendered.flush();
    const actions = threadActions(rendered.host);
    const part = testPart("writing");
    act(() => {
      rendered.host.composer.add({
        ...part.part,
        blocksDraftStart: () => part.part.holds?.(THREAD) === true,
      });
      actions.openDraft("w1");
    });
    part.hold(THREAD);
    await userEvent.setup().type(screen.getByTestId("composer-input"), "still writing{Enter}");
    expect(rendered.host.window.get(DRAFT_MESSAGE).text).toBe("still writing");
    expect(screen.getByTestId<HTMLButtonElement>("send").disabled).toBe(true);
    expect(await actions.sendDraft()).toBe(false);
    expect(await actions.createDraft()).toBeUndefined();
    expect(rendered.client.callsTo("threads.create")).toEqual([]);
    part.hold(null);
    expect(screen.getByTestId<HTMLButtonElement>("send").disabled).toBe(false);
  });

  // spec: UI-1078
  test("a part's panel and button join the thread's composer in the order added, until removed", () => {
    const rendered = renderThread(<ComposerWidget />, fixtureEvents("text_reply"));
    expect(screen.queryByTestId("a-panel")).toBeNull();
    const a = testPart("a");
    const b = testPart("b");
    let removeA = () => {};
    act(() => {
      removeA = rendered.host.composer.add(a.part);
      rendered.host.composer.add(b.part);
    });
    const length = rendered.host.client.model.thread(THREAD)?.state.transcript.length;
    expect(screen.getByTestId("a-panel").textContent).toBe(`${THREAD}:${length}`);
    expect(screen.getByTestId("a-button").textContent).toBe(THREAD);
    const order = [...document.querySelectorAll("[data-testid$='-panel'], [data-testid$='-button']")].map((element) =>
      element.getAttribute("data-testid"),
    );
    expect(order).toEqual(["a-panel", "b-panel", "a-button", "b-button"]);
    act(() => removeA());
    expect(screen.queryByTestId("a-panel")).toBeNull();
    expect(screen.queryByTestId("a-button")).toBeNull();
    expect(screen.getByTestId("b-button")).toBeDefined();
  });

  // spec: UI-1078
  test("a part holding the thread takes the composer's place, its panel staying and thread.abort registered", () => {
    const rendered = renderThread(<ComposerWidget />, fixtureEvents("text_reply"));
    const a = testPart("a");
    act(() => {
      rendered.host.composer.add(a.part);
    });
    a.hold("another");
    expect(screen.getByTestId("composer")).toBeDefined();
    a.hold(THREAD);
    expect(screen.queryByTestId("composer")).toBeNull();
    expect(screen.getByTestId("a-panel")).toBeDefined();
    expect(rendered.host.commands.list().map((command) => command.id)).toContain("thread.abort");
    a.hold(null);
    expect(screen.getByTestId("composer")).toBeDefined();
  });

  // spec: UI-1078, UI-023
  test("the draft composer shows the parts' draft buttons, and a part holding the draft makes it read-only", async () => {
    const rendered = renderWithHost(<ChatWidget />);
    rendered.client.connected();
    rendered.client.index({
      workspaces: [{ ...workspace("w1", [folder("w1", "fe")]), name: "checkout" }],
      threads: [thread("t1", "older", "w1")],
    });
    rendered.flush();
    const a = testPart("a");
    act(() => {
      rendered.host.composer.add(a.part);
      threadActions(rendered.host).openDraft("w1");
    });
    const button = screen.getByTestId("a-draft-button") as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await userEvent.setup().type(screen.getByTestId("composer-input"), "hello");
    a.hold(undefined);
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).readOnly).toBe(true);
    expect((screen.getByTestId("send") as HTMLButtonElement).disabled).toBe(true);
    expect(rendered.host.window.get(DRAFT_MESSAGE).text).toBe("hello");
    expect(rendered.client.callsTo("threads.create")).toEqual([]);
    a.hold(null);
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).readOnly).toBe(false);
  });

  // spec: UI-2178
  test("the parts' draft panels stand above the draft's composer in the order added, told what their buttons are", async () => {
    const rendered = renderWithHost(<ChatWidget />);
    rendered.client.connected();
    rendered.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "older", "w1")] });
    rendered.flush();
    const a = testPart("a");
    const b = testPart("b");
    act(() => {
      rendered.host.composer.add(a.part);
      rendered.host.composer.add(b.part);
      threadActions(rendered.host).openDraft("w1");
    });
    const shown = () =>
      [...document.querySelectorAll("[data-testid$=-panel], [data-testid=composer]")].map((element) =>
        element.getAttribute("data-testid"),
      );
    expect(shown()).toEqual(["a-draft-panel", "b-draft-panel", "composer"]);
    expect(a.drafts.at(-1)?.disabled).toBe(false);

    let read = (_done: boolean) => {};
    act(() => {
      rendered.host.window.set(DRAFT_READS, [new Promise<boolean>((resolve) => (read = resolve))]);
      rendered.host.window.set(DRAFT_CREATING, true);
    });
    const { disabled, ready } = a.drafts.at(-1) ?? {};
    expect([disabled, (screen.getByTestId("a-draft-button") as HTMLButtonElement).disabled]).toEqual([true, true]);
    let complete = false;
    const waiting = ready?.().then(() => (complete = true));
    await Promise.resolve();
    expect(complete).toBe(false);
    read(true);
    await waiting;
    expect(complete).toBe(true);

    act(() => threadActions(rendered.host).select("t1"));
    expect(shown().filter((id) => id?.includes("draft"))).toEqual([]);
  });
});
