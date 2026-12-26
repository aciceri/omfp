/** L4: the messages on their way in `omfp:chat`, from Send to the transcript or back to the composer (UI-1979). */

import { afterEach, describe, expect, test } from "bun:test";
import { CallError } from "@omfp/client";
import type { ThreadEvent } from "@omfp/core";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { draftKey, ERRORS, SELECTED_THREAD } from "../../../src/sdk/index.ts";
import { ChatWidget } from "../../../src/widgets/chat/index.ts";
import { fixtureEvents } from "./fixtures.ts";
import { renderThread, THREAD } from "./harness.tsx";

afterEach(cleanup);

const BASE = fixtureEvents("text_reply");
const user = (content: string): ThreadEvent =>
  ({ kind: "pi", event: { type: "message_end", message: { role: "user", content, timestamp: 9 } } }) as ThreadEvent;
const input = () => screen.getByTestId("composer-input") as HTMLTextAreaElement;
const submit = (value: string) => {
  fireEvent.change(input(), { target: { value } });
  fireEvent.submit(screen.getByTestId("composer"));
};
const pending = () =>
  screen.queryAllByTestId("pending-message").map((row) => [
    row.dataset.phase,
    within(row)
      .queryAllByTestId("plain-text")
      .map((text) => text.textContent)
      .join(),
    within(row).queryByTestId("sending-mark")?.textContent,
  ]);
const accepted = { agentInvoked: true, promptId: "a" };

describe("pending messages", () => {
  // spec: UI-1979, UI-1968
  test("quick sends appear at once, turn solid on acceptance and give way to the transcript", async () => {
    const { client, flush } = renderThread(<ChatWidget />, BASE);
    submit("first");
    submit("second");
    expect(input().value).toBe("");
    expect(pending()).toEqual([
      ["sending", "first", "Sending…"],
      ["sending", "second", "Sending…"],
    ]);
    await act(async () => client.callsTo("thread.prompt")[0]?.resolve(accepted));
    expect(pending()).toEqual([
      ["accepted", "first", undefined],
      ["sending", "second", "Sending…"],
    ]);
    client.thread(THREAD, [...BASE, user("first")]);
    flush();
    expect(pending()).toEqual([["sending", "second", "Sending…"]]);
    client.thread(THREAD, [...BASE, user("first"), user("second")]);
    flush();
    expect(pending()).toEqual([]);
    await act(async () => client.callsTo("thread.prompt")[1]?.resolve(accepted));
    expect(pending()).toEqual([]);
  });

  // spec: UI-1979, UI-1080, UI-1727
  test.each([
    ["refused", new Error("refused")],
    ["lost", new CallError({ kind: "connection_lost" })],
  ])("a %s message moves back to the composer", async (_, error) => {
    const { client } = renderThread(<ChatWidget />, BASE);
    submit("again");
    expect(pending()).toHaveLength(1);
    await act(async () => client.callsTo("thread.prompt")[0]?.reject(error));
    expect(pending()).toEqual([]);
    expect(input().value).toBe("again");
  });

  // spec: UI-1979, UI-064
  test("a message waits in its own chat through a switch, with its images", async () => {
    const { client, host, flush } = renderThread(<ChatWidget />, BASE);
    act(() =>
      host.window.set(draftKey(THREAD), {
        text: "look",
        pastes: [],
        images: [{ type: "image", data: btoa("x"), mimeType: "image/png" }],
      }),
    );
    fireEvent.submit(screen.getByTestId("composer"));
    act(() => host.window.set(SELECTED_THREAD, "02T"));
    client.thread("02T", BASE);
    flush();
    expect(pending()).toEqual([]);
    act(() => host.window.set(SELECTED_THREAD, THREAD));
    client.thread(THREAD, BASE);
    flush();
    expect(pending()).toEqual([["sending", "look", "Sending…"]]);
    expect(within(screen.getByTestId("pending-message")).getAllByRole("img")).toHaveLength(1);
  });

  // spec: UI-1979, UI-1053
  test("a shell command and a command handled without a turn leave no message", async () => {
    const { client } = renderThread(<ChatWidget />, BASE);
    submit("!pwd");
    expect(pending()).toEqual([]);
    submit("/dirs");
    expect(pending()).toHaveLength(1);
    await act(async () => client.callsTo("thread.prompt")[1]?.resolve({ agentInvoked: false, promptId: "b" }));
    expect(pending()).toEqual([]);
  });

  const lost = new CallError({ kind: "connection_lost" });
  const status = () => screen.getByTestId("send-status").textContent;
  const CHECK = "This may have been sent. Check this thread.";

  // spec: UI-2094, UI-1975
  test("a message whose reply was lost leaves the composer once the conversation has it", async () => {
    const { client, flush } = renderThread(<ChatWidget />, BASE);
    submit("again");
    await act(async () => client.callsTo("thread.prompt")[0]?.reject(lost));
    expect([input().value, status()]).toEqual(["again", CHECK]);
    client.thread(THREAD, [...BASE, user("again")]);
    flush();
    expect([input().value, status()]).toEqual(["", ""]);
    expect(pending()).toEqual([]);
    expect(client.callsTo("thread.prompt")).toHaveLength(1);
  });

  // spec: UI-2094
  test("a reply lost after the message arrived restores nothing and warns of nothing", async () => {
    const { client, host, flush } = renderThread(<ChatWidget />, BASE);
    submit("again");
    client.thread(THREAD, [...BASE, user("again")]);
    flush();
    await act(async () => client.callsTo("thread.prompt")[0]?.reject(lost));
    expect(input().value).toBe("");
    expect(status()).not.toContain(CHECK);
    expect(host.window.get(ERRORS)).toEqual([]);
  });

  // spec: UI-2094, UI-1974, UI-1975
  test("only the message that arrived leaves; other failed ones and newer text stay", async () => {
    const { client, flush } = renderThread(<ChatWidget />, BASE);
    submit("one");
    submit("two");
    submit("three");
    fireEvent.change(input(), { target: { value: "new" } });
    const calls = client.callsTo("thread.prompt");
    await act(async () => calls[0]?.reject(lost));
    await act(async () => calls[1]?.reject(lost));
    await act(async () => calls[2]?.reject(new Error("refused")));
    expect(input().value).toBe("one\n\ntwo\n\nthree\n\nnew");
    client.thread(THREAD, [...BASE, user("two")]);
    flush();
    expect([input().value, status()]).toEqual(["one\n\nthree\n\nnew", CHECK]);
    client.thread(THREAD, [...BASE, user("two"), user("one")]);
    flush();
    expect([input().value, status()]).toEqual(["three\n\nnew", ""]);
  });

  // spec: UI-2094, UI-1974
  test("an edited draft stays as it is when the message arrives", async () => {
    const { client, flush } = renderThread(<ChatWidget />, BASE);
    submit("again");
    await act(async () => client.callsTo("thread.prompt")[0]?.reject(lost));
    fireEvent.change(input(), { target: { value: "again, but better" } });
    client.thread(THREAD, [...BASE, user("again")]);
    flush();
    expect(input().value).toBe("again, but better");
  });

  // spec: UI-2094, UI-1979
  test("a message sent again by hand is not taken for the lost one", async () => {
    const { client, flush } = renderThread(<ChatWidget />, BASE);
    submit("again");
    await act(async () => client.callsTo("thread.prompt")[0]?.reject(lost));
    fireEvent.submit(screen.getByTestId("composer"));
    expect(pending()).toEqual([["sending", "again", "Sending…"]]);
    await act(async () => client.callsTo("thread.prompt")[1]?.reject(new Error("refused")));
    expect(input().value).toBe("again");
    client.thread(THREAD, [...BASE, user("again")]);
    flush();
    // The refused one is known not to have been sent: the draft is the user's to keep.
    expect(input().value).toBe("again");
  });

  // spec: UI-2094, UI-064
  test("a message that arrives while another chat is open is gone on the way back", async () => {
    const { client, host, flush } = renderThread(<ChatWidget />, BASE);
    submit("again");
    act(() => host.window.set(SELECTED_THREAD, "02T"));
    client.thread("02T", BASE);
    flush();
    await act(async () => client.callsTo("thread.prompt")[0]?.reject(lost));
    client.thread(THREAD, [...BASE, user("again")]);
    flush();
    act(() => host.window.set(SELECTED_THREAD, THREAD));
    flush();
    expect([input().value, status()]).toEqual(["", ""]);
  });
});
