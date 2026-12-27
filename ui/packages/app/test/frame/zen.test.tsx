/**
 * Zen mode (UI-1986), compact mobile draft mode bar (UI-1984), tucked command-palette controls (UI-1985), and
 * full-main sideways palette swipe on phones.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Frame } from "../../src/frame/frame.tsx";
import { DRAFT_THREAD, SELECTED_THREAD, ZEN_MODE } from "../../src/sdk/index.ts";
import { BUILTIN_WIDGETS } from "../../src/view/registry.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { ManualTimers, renderWithHost, testHost } from "../support/host.tsx";
import { installResizeObserver, resize } from "../support/resize.ts";

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-zen");
});

function setup(width = 1400) {
  const stop = installResizeObserver();
  const base = testHost(undefined, {
    importer: () => new Promise<unknown>(() => {}),
    reportTimers: new ManualTimers(),
    noticeTimers: new ManualTimers(),
  });
  base.client.answers.set("widgets.report", () => ({}));
  base.client.answers.set("thread.models", () => ({ models: [{ provider: "anthropic", id: "opus", name: "Opus" }] }));
  base.client.answers.set("harnesses.list", () => ({ profiles: [] }));
  const rendered = renderWithHost(<Frame registry={BUILTIN_WIDGETS} now={() => 0} />, base);
  rendered.client.connected();
  rendered.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "Alpha", "w1")] });
  act(() => rendered.host.window.set(SELECTED_THREAD, "t1"));
  rendered.client.thread("t1", []);
  rendered.client.views("w1", {});
  rendered.flush();
  resize(screen.getByTestId("app"), width);
  return { ...rendered, user: userEvent.setup(), stop };
}

describe("Zen mode", () => {
  // spec: UI-1986
  test("window.zen toggles data-zen on html and app, persists in ZEN_MODE, and renders floating controls with hint", async () => {
    const { host, user, stop } = setup(1400);
    try {
      expect(document.documentElement.getAttribute("data-zen")).toBeNull();
      expect(screen.getByTestId("app").dataset.zen).toBeUndefined();
      expect(screen.queryByTestId("zen-controls")).toBeNull();

      // Command is registered under `window.zen` and alias `zen`.
      expect(host.commands.resolve("zen")?.id).toBe("window.zen");
      expect(host.commands.resolve("window.zen")?.title).toBe("Enter Zen mode");

      act(() => {
        expect(host.commands.run("window.zen")).toBe(true);
      });
      expect(host.window.get(ZEN_MODE)).toBe(true);
      expect(document.documentElement.getAttribute("data-zen")).toBe("true");
      expect(screen.getByTestId("app").dataset.zen).toBe("true");
      expect(host.commands.resolve("window.zen")?.title).toBe("Exit Zen mode");
      expect(screen.getByTestId("zen-hint").textContent).toContain("Zen is on.");

      // Clicking the floating Zen commands button opens the command palette.
      await user.click(screen.getByTestId("zen-commands"));
      expect(screen.getByTestId("commands-sheet")).toBeDefined();
      await user.keyboard("{Escape}");

      // Explicit `off` exits Zen and clears data-zen.
      act(() => {
        expect(host.commands.run("window.zen", ["off"])).toBe(true);
      });
      expect(host.window.get(ZEN_MODE)).toBe(false);
      expect(document.documentElement.getAttribute("data-zen")).toBeNull();
      expect(screen.queryByTestId("zen-controls")).toBeNull();
    } finally {
      stop();
    }
  });

  // spec: UI-1986
  test("on a phone, entering Zen shows touch hint and sideways swipe on main frame opens the command palette", () => {
    const { host, stop } = setup(390);
    try {
      act(() => {
        expect(host.commands.run("window.zen", ["on"])).toBe(true);
      });
      expect(screen.getByTestId("zen-hint").textContent).toContain("Swipe sideways");
      const main = document.querySelector(".omfp-frame__main");
      expect(main).not.toBeNull();
      // Swipe right across .omfp-frame__main opens the command palette.
      const touch = (x: number, y: number) => ({ identifier: 1, clientX: x, clientY: y });
      fireEvent.touchStart(main as Element, { touches: [touch(80, 200)] });
      fireEvent.touchEnd(main as Element, { touches: [], changedTouches: [touch(200, 205)] });
      expect(screen.getByTestId("commands-sheet")).toBeDefined();
    } finally {
      stop();
    }
  });

  // spec: UI-2083
  test("choosing Zen in the command palette turns it on and off at once, without the `:` line", async () => {
    const { host, user, stop } = setup(390);
    const pick = async (title: string) => {
      act(() => {
        expect(host.commands.run("palette.open", ["touch"])).toBe(true);
      });
      const row = within(screen.getByTestId("commands-sheet")).getByText(title).closest("[role=option]");
      expect(row?.getAttribute("data-more")).toBeNull();
      await user.click(row as Element);
      expect(screen.queryAllByTestId("commands-sheet").length).toBe(0);
      expect(screen.queryAllByTestId("command-line").length).toBe(0);
    };
    try {
      await pick("Enter Zen mode");
      expect(host.window.get(ZEN_MODE)).toBe(true);
      await pick("Exit Zen mode");
      expect(host.window.get(ZEN_MODE)).toBe(false);
      expect(document.documentElement.getAttribute("data-zen")).toBeNull();
    } finally {
      stop();
    }
  });
});

describe("the palette button of the frame", () => {
  // spec: UI-2121
  test("a phone has it without Zen and without a bar of its own, and a press leaves the focus in the message box", async () => {
    const { host, user, stop } = setup(390);
    try {
      expect(host.window.get(ZEN_MODE)).toBe(false);
      const button = screen.getByTestId("zen-commands");
      // A prevented mousedown keeps the focus, and with it the keyboard, where it was.
      expect(fireEvent.mouseDown(button)).toBe(false);
      await user.click(button);
      expect(screen.getByTestId("commands-sheet")).toBeDefined();
    } finally {
      stop();
    }
  });
});

describe("compact mobile draft chrome", () => {
  // spec: UI-1984, UI-1985
  test("a phone draft shows its title in the single top mode bar and its model in the message box, with no second header or swarm button", () => {
    const { host, stop } = setup(390);
    try {
      act(() => {
        host.window.set(SELECTED_THREAD, undefined);
        host.window.set(DRAFT_THREAD, { workspaceId: "w1" });
      });
      // No second DraftHeader stacked beneath the mode bar.
      expect(screen.queryAllByTestId("thread-header").length).toBe(0);
      // The single top mode bar holds the draft title only.
      const bar = screen.getByTestId("mode-bar");
      expect(within(bar).getByTestId("mode-thread-title").textContent).toBe("New thread");
      expect(within(bar).queryAllByTestId("model-switcher").length).toBe(0);
      expect(within(screen.getByTestId("composer")).getAllByTestId("model-switcher").length).toBe(1);
      // Peripheral buttons (view picker, messages, swarm) are tucked into the command palette.
      expect(screen.queryAllByTestId("mode-view-pick").length).toBe(0);
      expect(screen.queryAllByTestId("mode-messages").length).toBe(0);
      expect(screen.queryAllByTestId("swarm-launch").length).toBe(0);
      // Mobile draft send button uses compact label "Start".
      expect(screen.getByTestId("send").textContent).toContain("Start");
    } finally {
      stop();
    }
  });
});
