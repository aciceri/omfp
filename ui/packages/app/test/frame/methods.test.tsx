/**
 * L4: the window against a daemon that lacks methods (`HelloResult.methods`): what calls a missing method is hidden or
 * says it is not available, nothing calls it, and a refused call raises no error toast.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { CallError } from "@omfp/client";
import { METHODS } from "@omfp/protocol";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ERRORS, reportError, SELECTED_THREAD, WidgetScope } from "../../src/sdk/index.ts";
import { ComposerWidget } from "../../src/widgets/chat/index.ts";
import { McpWidget } from "../../src/widgets/mcp/index.ts";
import { TerminalWidget } from "../../src/widgets/terminal/index.tsx";
import { TreeWidget } from "../../src/widgets/tree/index.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { renderWithHost, testHost } from "../support/host.tsx";
import { fixtureEvents, summary } from "../widgets/chat/fixtures.ts";
import { renderThread, THREAD } from "../widgets/chat/harness.tsx";

afterEach(cleanup);

/** Every method but `missing`. */
function without(...missing: string[]): string[] {
  return METHODS.filter((method) => !missing.includes(method));
}

describe("methods the daemon lacks", () => {
  // spec: UI-180
  test("the composer has a mic only when the daemon has live voice", () => {
    const rendered = renderThread(<ComposerWidget />, fixtureEvents("text_reply"));
    expect(screen.queryByTestId("live-mic")).not.toBeNull();
    rendered.client.connected(without("thread.live_start"));
    rendered.flush();
    expect(screen.queryByTestId("live-mic")).toBeNull();
  });

  // spec: UI-361
  test("without prompts.history, Up in the composer moves the caret and asks nothing", async () => {
    const rendered = renderThread(<ComposerWidget />, fixtureEvents("text_reply"));
    rendered.client.connected(without("prompts.history"));
    rendered.flush();
    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    await userEvent.click(input);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(rendered.client.callsTo("prompts.history")).toEqual([]);
  });

  // spec: UI-083
  test("the session tree says it is not available without thread.tree, and offers only the actions there are", () => {
    const base = testHost();
    base.client.answers.set("thread.tree", () => ({ leafId: "a1", tree: [] }));
    base.host.window.set(SELECTED_THREAD, THREAD);
    const test = renderWithHost(<TreeWidget />, base);
    test.client.connected(without("thread.tree"));
    test.client.index({ threads: [summary(THREAD)] });
    test.client.thread(THREAD, fixtureEvents("text_reply"));
    test.flush();
    expect(screen.getByTestId("tree-unavailable").textContent).toContain("this daemon does not offer it");
    expect(test.client.callsTo("thread.tree")).toEqual([]);
  });

  // spec: UI-290
  test("the MCP panel says it is not available without thread.mcp_servers; no reload without thread.mcp_reconnect", () => {
    const base = testHost();
    base.host.window.set(SELECTED_THREAD, "t1");
    const test = renderWithHost(<McpWidget />, base);
    test.client.connected(without("thread.mcp_servers"));
    test.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "work", "w1")] });
    test.flush();
    expect(screen.queryByTestId("mcp-unavailable")).not.toBeNull();
    expect(test.client.callsTo("thread.mcp_servers")).toEqual([]);

    test.client.answers.set("thread.mcp_servers", () => ({ servers: [], projectConfig: null }));
    test.client.connected(without("thread.mcp_reconnect"));
    test.flush();
    expect(screen.queryByTestId("mcp")).not.toBeNull();
    expect(screen.queryByTestId("mcp-reload-all")).toBeNull();
  });

  // spec: TRM-105
  test("a terminal says it is not available without terminals.start and starts nothing", () => {
    const test = testHost();
    test.client.connected(without("terminals.start"));
    renderWithHost(
      <WidgetScope value={{ instance: "terminal", reference: "omfp:terminal", workspaceId: "01W" }}>
        <TerminalWidget />
      </WidgetScope>,
      test,
    );
    test.client.views("01W");
    test.flush();
    expect(screen.queryByTestId("terminal-unavailable")).not.toBeNull();
    expect(test.client.callsTo("terminals.start")).toEqual([]);
  });

  // spec: UI-521
  test("a call the client refused because the daemon lacks its method raises no error", () => {
    const test = testHost();
    reportError(test.host, new CallError({ kind: "unsupported", method: "thread.live_start" }));
    expect(test.host.window.get(ERRORS)).toEqual([]);
    reportError(test.host, new CallError({ kind: "closed" }));
    expect(test.host.window.get(ERRORS)).toHaveLength(1);
  });
});
