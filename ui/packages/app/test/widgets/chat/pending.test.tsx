/** L4: the messages on their way in `omfp:chat`, from Send to the transcript or back to the composer (UI-1979). */

import { afterEach, describe, expect, test } from "bun:test";
import { CallError } from "@omfp/client";
import type { ThreadEvent } from "@omfp/core";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { draftKey, SELECTED_THREAD } from "../../../src/sdk/index.ts";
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
});
