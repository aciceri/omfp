/** L4: a `codemode` call's card: its script highlighted, its output, and the calls the script made as compact rows. */

import { afterEach, expect, test } from "bun:test";
import type { ToolResultMessage, ToolRun } from "@omfp/core";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SELECTED_THREAD, strings } from "../../../src/sdk/index.ts";
import { type ToolCard, toolCard } from "../../../src/vm/tool.ts";
import { ToolCardView } from "../../../src/widgets/chat/message.tsx";
import { folder, thread, workspace } from "../../support/fixtures.ts";
import { renderWithHost, testHost } from "../../support/host.tsx";

afterEach(cleanup);

const CODE = 'const text = await tools.read({ path: "a.txt" });\nreturn text;';

/** Renders `card` in thread `t1`. */
function show(card: ToolCard): HTMLElement {
  const test = testHost();
  test.client.connected();
  test.client.index({ workspaces: [workspace("w1", [folder("w1", "src")])], threads: [thread("t1", "cards", "w1")] });
  test.host.window.set(SELECTED_THREAD, "t1");
  renderWithHost(<ToolCardView threadId="t1" cardKey={card.toolCallId} card={card} />, test);
  test.flush();
  return screen.getAllByTestId("tool-card")[0] as HTMLElement;
}

function run(id: string, name: string, args: ToolRun["args"], text: string, parent?: string): ToolRun {
  return {
    tool_call_id: id,
    tool_name: name,
    args,
    intent: null,
    status: "succeeded",
    partial_result: null,
    preview: null,
    result: { content: [{ type: "text", text }] },
    background: null,
    ...(parent === undefined ? {} : { parent_tool_call_id: parent }),
  };
}

// spec: UI-1161, UI-1162, UI-090
test("the codemode card shows the script, its output and its calls, each opening to its own card", async () => {
  const script = run("cm", "codemode", { code: CODE }, "Script completed in 0.1s\nalpha");
  const read = run("cm/1", "read", { path: "a.txt" }, "alpha", "cm");
  const nested = new Map([["cm", [read]]]);
  const result: ToolResultMessage = { role: "toolResult", toolCallId: "cm", toolName: "codemode", isError: false };
  const element = show(toolCard("cm", undefined, script, result, undefined, nested));
  expect(element.dataset.view).toBe("codemode");
  await userEvent.click(within(element).getAllByTestId("toggle")[0] as HTMLElement);
  const content = within(element).getAllByTestId("tool-content")[0] as HTMLElement;
  expect(content.textContent).toBe(CODE);
  // Highlighted as JavaScript (UI-090), once its grammar's chunk loaded: the first run of a process waits for it.
  await waitFor(() => expect(content.querySelector(".hljs-keyword")).not.toBeNull());
  expect(within(element).getAllByTestId("tool-result")[0]?.textContent).toBe("Script completed in 0.1s\nalpha");
  const calls = within(element).getByTestId("nested-calls");
  expect(calls.getAttribute("aria-label")).toBe(strings.chat.tool.nestedCalls(1));
  const [row] = within(calls).getAllByTestId("tool-card");
  expect([row?.dataset.tool, row?.dataset.call, row?.dataset.status]).toEqual(["read", "cm/1", "succeeded"]);
  const toggle = within(row as HTMLElement).getByTestId("toggle");
  // A compact row until opened.
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await userEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(within(row as HTMLElement).getByText("alpha")).toBeDefined();
});
