/** L4: on a touch screen one press pastes into the empty message box (UI-2199). */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { threadActions } from "../../../src/sdk/actions.ts";
import {
  DRAFT_CREATING,
  draftKey,
  EMPTY_DRAFT,
  ERRORS,
  IOS_CHANGED,
  SELECTED_THREAD,
  SUCCESSES,
} from "../../../src/sdk/index.ts";
import { ComposerWidget } from "../../../src/widgets/chat/index.ts";
import { workspace } from "../../support/fixtures.ts";
import { PointerMedia } from "../../support/pointer.ts";
import { fixtureEvents } from "./fixtures.ts";
import { renderThread, THREAD } from "./harness.tsx";

const browserClipboard = navigator.clipboard;
let pointer: PointerMedia;

/** Puts `value` in the place of the page's clipboard; a page on plain HTTP has none. */
function setClipboard(value: unknown): void {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value });
}

/** The person's answer in the browser's settings, which the page hears about. */
async function permit(state: PermissionState): Promise<void> {
  const status = await navigator.permissions.query({ name: "clipboard-read" as PermissionName });
  await act(async () => {
    Object.assign(status, { state });
    status.dispatchEvent(new Event("change"));
  });
}

beforeEach(() => {
  pointer = new PointerMedia(true);
});

afterEach(async () => {
  cleanup();
  pointer.restore();
  Reflect.deleteProperty(window, "omfpIos");
  setClipboard(browserClipboard);
  await permit("granted");
});

const input = () => screen.getByTestId<HTMLTextAreaElement>("composer-input");
const offer = () => screen.findByTestId("paste");
const tap = async (target: Element) => userEvent.pointer({ keys: "[TouchA]", target });
/** Whether the button shows once the page knows what the browser allows. */
async function offered(): Promise<boolean> {
  await act(async () => {});
  return screen.queryByTestId("paste") !== null;
}

describe("the Paste button", () => {
  // spec: UI-2199, UI-421
  test("one tap fills the empty box with the copied text, and the keyboard stays down or up as it was", async () => {
    await navigator.clipboard.writeText("just check\r\ngit push");
    const { client } = renderThread(<ComposerWidget />, fixtureEvents("text_reply"));
    expect((await offer()).textContent).toBe("Paste");
    await tap(await offer());
    await waitFor(() => expect(input().value).toBe("just check\ngit push"));
    expect(document.activeElement === input()).toBe(false);
    expect(await offered()).toBe(false);
    await userEvent.click(screen.getByTestId("send"));
    expect(client.callsTo("thread.prompt")[0]?.params).toEqual({ threadId: THREAD, text: "just check\ngit push" });

    await userEvent.click(input());
    await tap(await offer());
    await waitFor(() => expect(input().value).toBe("just check\ngit push"));
    expect(document.activeElement === input()).toBe(true);
    expect(input().selectionStart).toBe("just check\ngit push".length);
  });

  // spec: UI-2199, UI-357, UI-060
  test("it pastes as the box does: a large text as a chip, a picture as one", async () => {
    const { host } = renderThread(<ComposerWidget />, fixtureEvents("text_reply"));
    const empty = () => act(() => host.window.set(draftKey(THREAD), EMPTY_DRAFT));
    const long = Array.from({ length: 12 }, (_, at) => `line ${at + 1}`).join("\n");
    await navigator.clipboard.writeText(long);
    await tap(await offer());
    await waitFor(() => expect(input().value).toBe("[Paste #1, +12 lines]"));
    expect(host.window.get(draftKey(THREAD)).pastes).toEqual([{ id: 1, text: long }]);

    empty();
    const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" });
    // A picture copied from a page comes with its address.
    const address = new Blob(["https://a.test/a.png"], { type: "text/plain" });
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": address, "image/png": png })]);
    await tap(await offer());
    await waitFor(() => expect(screen.getAllByTestId("attachment")).toHaveLength(1));
    expect(host.window.get(draftKey(THREAD)).images).toEqual([
      { type: "image", data: "iVBORw==", mimeType: "image/png" },
    ]);
    // The box is still empty: a second picture can follow.
    expect(input().value).toBe("");
    expect(await offered()).toBe(true);
  });

  // spec: UI-2199, UI-1970
  test("it shows only where a tap can paste, in a chat and in a new one", async () => {
    const { host, client, flush } = renderThread(<ComposerWidget />, fixtureEvents("text_reply"));
    expect(await offered()).toBe(true);
    act(() => host.window.set(draftKey(THREAD), { ...EMPTY_DRAFT, text: "typed" }));
    expect(await offered()).toBe(false);
    act(() => host.window.set(draftKey(THREAD), EMPTY_DRAFT));
    // The person refuses the page the clipboard, then allows it again.
    await permit("denied");
    expect(await offered()).toBe(false);
    await permit("granted");
    expect(await offered()).toBe(true);
    // A finger can still tap when a tablet has a keyboard, or something says it is one.
    Object.assign(window, { omfpIos: { keyboard: true, windows: true } });
    act(() => void window.dispatchEvent(new Event(IOS_CHANGED)));
    expect(await offered()).toBe(true);
    // The tablet docks a mouse.
    act(() => pointer.set(false));
    expect(await offered()).toBe(false);
    act(() => pointer.set(true));
    expect(await offered()).toBe(true);

    client.index({ workspaces: [workspace("w1")] });
    flush();
    act(() => threadActions(host).openDraft("w1"));
    expect(screen.getByTestId("composer").dataset["draft"]).toBe("true");
    expect(await offered()).toBe(true);
    act(() => host.window.set(DRAFT_CREATING, true));
    expect(await offered()).toBe(false);
  });

  // spec: UI-2199
  test("a page without a clipboard has no button", async () => {
    setClipboard(undefined);
    renderThread(<ComposerWidget />, fixtureEvents("text_reply"));
    expect(await offered()).toBe(false);
  });

  // spec: UI-2199
  test("a browser that tells no permission, like Safari, is asked by the tap; one that reads text alone, for that", async () => {
    const { permissions } = navigator;
    Object.defineProperty(navigator, "permissions", {
      configurable: true,
      value: { query: () => Promise.reject(new TypeError("'clipboard-read' is not a valid permission name")) },
    });
    try {
      renderThread(<ComposerWidget />, fixtureEvents("text_reply"));
      setClipboard({ readText: async () => "plain" });
      await tap(await offer());
      await waitFor(() => expect(input().value).toBe("plain"));
    } finally {
      Object.defineProperty(navigator, "permissions", { configurable: true, value: permissions });
    }
  });

  // spec: UI-2199, UI-520
  test("closing the browser's own prompt changes nothing; an empty clipboard and a failed read say what to do", async () => {
    const { host } = renderThread(<ComposerWidget />, fixtureEvents("text_reply"));
    const said = () => ({
      box: input().value,
      errors: host.window.get(ERRORS).map(({ text }) => text),
      notes: host.window.get(SUCCESSES).map(({ text }) => text),
    });
    setClipboard(reader(() => Promise.reject(new DOMException("The prompt was closed", "NotAllowedError"))));
    await tap(await offer());
    await act(async () => {});
    expect(said()).toEqual({ box: "", errors: [], notes: [] });

    for (const nothing of [[], [item("text/plain", "")], [item("text/html", "<hr>")]]) {
      setClipboard(reader(async () => nothing));
      await tap(await offer());
      await waitFor(() =>
        expect(said()).toEqual({
          box: "",
          errors: [],
          notes: ["Nothing to paste. Copy some text or a picture first."],
        }),
      );
      act(() => host.window.set(SUCCESSES, []));
    }

    setClipboard(reader(() => Promise.reject(new DOMException("Clipboard item went away", "DataError"))));
    await tap(await offer());
    await waitFor(() =>
      expect(said()).toEqual({
        box: "",
        errors: [
          "Nothing was pasted. Tap the message box, hold it and choose Paste instead. The browser said: Clipboard item went away",
        ],
        notes: [],
      }),
    );
  });

  // spec: UI-2199, UI-064
  test("a prompt answered once another chat is open pastes into neither chat", async () => {
    const { host, client, flush } = renderThread(<ComposerWidget />, fixtureEvents("text_reply"));
    const answer = Promise.withResolvers<ClipboardItem[]>();
    setClipboard(reader(() => answer.promise));
    fireEvent.click(await offer());
    act(() => host.window.set(SELECTED_THREAD, "02T"));
    client.thread("02T", fixtureEvents("text_reply"));
    flush();
    await act(async () => answer.resolve([item("text/plain", "for the first chat")]));
    await offer();
    expect([input().value, host.window.get(draftKey(THREAD)).text, host.window.get(draftKey("02T")).text]).toEqual([
      "",
      "",
      "",
    ]);
  });
});

function item(type: string, content: string): ClipboardItem {
  return new ClipboardItem({ [type]: new Blob([content], { type }) });
}

/** A clipboard whose every read goes through `read`. */
function reader(read: () => Promise<ClipboardItem[]>) {
  return {
    read,
    readText: () => Promise.reject(new Error("a second read would ask the person again")),
  };
}
