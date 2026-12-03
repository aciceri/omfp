/** L4: `omfp:canvas`, the default view's empty side panel (UI-1000). */

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, screen } from "@testing-library/react";
import { renderWithHost } from "../../../app/test/support/host.tsx";
import { DEFAULT_LAYOUT } from "../../src/layout.ts";
import { CanvasWidget } from "../../src/widgets/canvas/index.ts";
import { widgetEntry } from "../../src/widgets.ts";

afterEach(cleanup);

describe("omfp:canvas", () => {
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
