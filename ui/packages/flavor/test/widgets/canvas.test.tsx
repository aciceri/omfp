/** L4: `omfp:canvas`, the default view's empty side panel (UI-1000). */

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, screen } from "@testing-library/react";
import { DRAFT_THREAD, SELECTED_THREAD } from "../../../app/src/sdk/index.ts";
import { thread, workspace } from "../../../app/test/support/fixtures.ts";
import { renderWithHost, testHost } from "../../../app/test/support/host.tsx";
import { DEFAULT_LAYOUT } from "../../src/layout.ts";
import { CanvasWidget } from "../../src/widgets/canvas/index.ts";
import { widgetEntry } from "../../src/widgets.ts";

afterEach(cleanup);

describe("omfp:canvas", () => {
  const native = {
    id: "Maple",
    account: "local",
    node: "Mac",
    access: "supervised",
    kind: "antigravity",
    tools: "native",
    checksLogin: false,
  } as const;

  // spec: UI-1767
  test("a native-only chat explains its limit and does not offer a missing Pi lane", () => {
    const base = testHost();
    base.host.window.set(SELECTED_THREAD, "one");
    const t = renderWithHost(<CanvasWidget />, base);
    t.client.connected(["harnesses.create", "harnesses.list"]);
    t.client.index({
      workspaces: [workspace("w1")],
      threads: [thread("one", "Maple", "w1", { harness: native, agentMethods: [] })],
    });
    t.flush();
    const canvas = screen.getByTestId("canvas");
    expect(canvas.textContent).toContain("Antigravity uses native tools only");
    expect(canvas.textContent).toContain("can’t edit this panel");
    expect(canvas.textContent).toContain("OMFP tools");
    expect(canvas.textContent).toContain("widget");
    expect(canvas.textContent).not.toMatch(/Ask the agent|Pi|crash course/);
    expect(t.client.calls).toEqual([]);
  });

  // spec: UI-1767
  test("panel guidance follows the current draft or selected chat, regardless of permission mode", () => {
    const t = renderWithHost(<CanvasWidget />);
    t.client.connected();
    t.client.index({
      workspaces: [workspace("w1")],
      threads: [
        thread("pi", "Plan", "w1"),
        thread("bridge", "Review", "w1", { harness: { ...native, kind: "claude", tools: "omfp" }, agentMethods: [] }),
        thread("native", "Read", "w1", { harness: { ...native, kind: "codex", access: "full" }, agentMethods: [] }),
      ],
    });
    t.flush();
    const canvas = screen.getByTestId("canvas");
    act(() =>
      t.host.window.set(DRAFT_THREAD, { workspaceId: "w1", harness: { identity: native, offer: "a".repeat(64) } }),
    );
    expect(canvas.textContent).toContain("Antigravity uses native tools only");
    expect(canvas.textContent).toContain("Pi");
    for (const id of ["bridge", "pi"]) {
      act(() => t.host.window.set(SELECTED_THREAD, id));
      expect(canvas.textContent).toContain("Ask the agent to fill it");
      expect(canvas.textContent).not.toContain("native tools only");
    }
    act(() => t.host.window.set(SELECTED_THREAD, "native"));
    expect(canvas.textContent).toContain("Codex uses native tools only");
    expect(canvas.textContent).not.toContain("Ask the agent");
    act(() => t.host.window.set(SELECTED_THREAD, undefined));
    expect(canvas.textContent).toContain("Antigravity uses native tools only");
    expect(t.client.calls).toEqual([]);
  });

  // spec: UI-1767
  test("a new draft without Pi or an account offers no agent until a suitable profile is chosen", () => {
    const base = testHost();
    base.host.window.set(DRAFT_THREAD, { workspaceId: "w1" });
    const t = renderWithHost(<CanvasWidget />, base);
    t.client.connected(["harnesses.create", "harnesses.list"]);
    t.client.index({});
    t.flush();
    const canvas = screen.getByTestId("canvas");
    expect(canvas.textContent).toContain("OMFP tools");
    expect(canvas.textContent).not.toMatch(/Ask the agent|Pi|crash course/);
  });

  // spec: UI-1000
  test("the default view's only side tab says the panel is empty, what the agent can put there, and the views", async () => {
    expect((await import(widgetEntry("canvas"))).default).toBe(CanvasWidget);
    expect(DEFAULT_LAYOUT.at(-1)).toEqual(["tabs", { id: "side" }, "omfp:canvas"]);
    renderWithHost(<CanvasWidget />);
    const canvas = screen.getByTestId("canvas");
    expect(canvas.textContent).toContain("This panel is empty");
    for (const said of [
      "Ask the agent to fill it: GitHub or Linear issues, the git diff, the repos in your workspace, anything.",
      "It can add tabs or remove the panel too.",
      "Each workspace can have several views; this is the default one.",
      "New here? Ask the agent for a crash course on what omfp can do",
    ]) {
      expect(canvas.textContent).toContain(said);
    }
  });
});
