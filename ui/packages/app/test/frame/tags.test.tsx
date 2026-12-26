/** L4: `:tag` and `:untag` on the selected thread (UI-2080), from the `:` line and the command palette. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { type OmfpHost, SELECTED_THREAD, SUCCESSES, type WidgetComponent } from "../../src/sdk/index.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { Frame } from "../support/flavor-frame.tsx";
import { renderWithHost, testHost } from "../support/host.tsx";
import { installResizeObserver, resize } from "../support/resize.ts";

let restore = () => {};
beforeEach(() => {
  restore = installResizeObserver();
});
afterEach(() => {
  cleanup();
  restore();
});

function setup(tags: { t1?: string[]; t2?: string[] } = {}) {
  const base = testHost(undefined, { importer: () => new Promise<unknown>(() => {}) });
  base.client.answers.set("widgets.report", () => ({}));
  base.client.answers.set("threads.tag", () => thread("t1", "Cart", "w1", { tags: ["favourite", "work"] }));
  const registry = new Map<string, WidgetComponent>(
    ["omfp:chat", "omfp:header", "omfp:workspace"].map((name) => [name, () => null]),
  );
  const t = renderWithHost(<Frame registry={registry} now={() => 0} />, base);
  t.client.connected();
  t.client.index({
    workspaces: [workspace("w1")],
    threads: [
      thread("t1", "Cart", "w1", tags.t1 ? { tags: tags.t1 } : {}),
      thread("t2", "Plan", "w1", tags.t2 ? { tags: tags.t2 } : {}),
    ],
  });
  act(() => t.host.window.set(SELECTED_THREAD, "t1"));
  t.client.thread("t1", []);
  t.client.views("w1", {});
  t.flush();
  resize(screen.getByTestId("app"), 1360);
  return t;
}
const successes = (host: OmfpHost) => host.window.get(SUCCESSES).map((success) => success.text);
const line = () => screen.getByTestId("command-line-input") as HTMLInputElement;

// spec: UI-2080
test("a tag command chosen in the palette opens the line; Enter saves the word typed, not a longer known tag", async () => {
  const t = setup({ t2: ["workshop"] });
  act(() => {
    t.host.commands.run("palette.open", []);
  });
  const search = screen.getByTestId("commands-search");
  fireEvent.change(search, { target: { value: ">tag thread" } });
  fireEvent.keyDown(search, { key: "Enter" });
  await waitFor(() => expect(line().value).toBe("tag "));
  fireEvent.change(line(), { target: { value: "tag work" } });
  expect(screen.getAllByTestId("command-option").map((option) => option.dataset.value)).toEqual(["tag workshop"]);
  fireEvent.keyDown(line(), { key: "Enter" });
  await waitFor(() => expect(successes(t.host)).toEqual(["Thread tagged #favourite #work"]));
  expect(t.client.callsTo("threads.tag").map((call) => call.params)).toEqual([{ threadId: "t1", add: ["work"] }]);
});

// spec: UI-2080
test("without any tag yet :tag still asks for one; :untag offers only the thread's tags", async () => {
  const t = setup();
  expect(t.host.commands.resolve("untag")).toBeUndefined();
  act(() => {
    t.host.commands.run("tag", []);
  });
  expect(line().value).toBe("tag ");
  expect(t.client.callsTo("threads.tag")).toHaveLength(0);
  cleanup();

  const tagged = setup({ t1: ["favourite", "work"], t2: ["plan", "work"] });
  expect(tagged.host.commands.resolve("tag")?.args?.([])).toEqual(["plan"]);
  expect(tagged.host.commands.resolve("untag")?.args?.(["work"])).toEqual(["favourite"]);
  tagged.client.answers.set("threads.tag", () => thread("t1", "Cart", "w1"));
  act(() => {
    tagged.host.commands.run("untag", ["favourite", "work"]);
  });
  await waitFor(() => expect(successes(tagged.host)).toEqual(["The thread has no tags"]));
  expect(tagged.client.callsTo("threads.tag").map((call) => call.params)).toEqual([
    { threadId: "t1", remove: ["favourite", "work"] },
  ]);
});
