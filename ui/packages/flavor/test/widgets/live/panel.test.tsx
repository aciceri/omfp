/** L4: Codex Live's chat panel, exercised with a fake WebRTC adapter. */

import { afterEach, expect, test } from "bun:test";
import type { ThreadEvent } from "@omfp/core";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { callUser, SELECTED_THREAD } from "omfp/sdk";
import { ChatWidget } from "../../../../app/src/widgets/chat/index.ts";
import { thread, workspace } from "../../../../app/test/support/fixtures.ts";
import { FakeClient, renderWithHost, testHost } from "../../../../app/test/support/host.tsx";
import type { LiveLine, LivePhase, LiveThread } from "../../../src/live/types.ts";
import { installLive } from "../../../src/live/window/index.tsx";
import type { LiveMedia } from "../../../src/live/window/media.ts";
import { SILENT_SOURCE } from "../../../src/live/window/spectrum.tsx";

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.motion;
});

function setup() {
  const client = new FakeClient();
  const base = testHost(client);
  client.connected();
  client.index({ threads: [thread("t1", "Voice test", "w1")], workspaces: [workspace("w1")] });
  client.thread("t1", []);
  base.host.window.set(SELECTED_THREAD, "t1");
  base.flush();
  const stop = Promise.withResolvers<unknown>();
  const connecting = Promise.withResolvers<unknown>();
  const muted: boolean[] = [];
  let closes = 0;
  client.answers.set("user.call", (raw) => {
    switch ((raw as { method: string }).method) {
      case "live.state":
        return { session: null, error: null };
      case "live.stop":
        return stop.promise;
      case "live.connect":
        return connecting.promise;
      default:
        return {};
    }
  });
  const api: Parameters<typeof installLive>[0] = {
    host: base.host,
    composer: (part) => base.host.composer.add(part),
    command: () => () => {},
    callUser: (method, params) => callUser(base.host, method, params),
  };
  const media: LiveMedia = {
    support: () => "webrtc",
    now: () => 0,
    open: async ({ onReady }) => ({
      source: SILENT_SOURCE,
      async connect(host, threadId) {
        await callUser(host, "live.connect", { threadId });
        onReady();
      },
      setMuted: (value) => muted.push(value),
      close: () => {
        closes++;
      },
    }),
  };
  const dispose = installLive(api, media);
  document.documentElement.dataset.motion = "reduced";
  renderWithHost(<ChatWidget />, base);
  // happy-dom ignores @layer; unwrap the injected styles to test the real selectors.
  const style = document.head.querySelector<HTMLStyleElement>('style[data-omfp="live"]');
  if (!style?.textContent) throw new Error("Missing live styles");
  style.textContent = style.textContent.replace(/^@layer [^\n]+ \{\n([\s\S]*?)^\}\n/gm, "$1");
  const state = (data: LiveThread) =>
    act(() =>
      client.transient({ type: "transient", topic: "thread/t1", event: { kind: "signal", name: "live", data } }),
    );
  const phase = (value: LivePhase, transcript: LiveLine[] = [], window = 1) =>
    state({ session: { owner: { client: "test", window }, phase: value, context_end: 0, transcript }, error: null });
  return {
    dispose: () => {
      act(dispose);
      stop.resolve({});
    },
    completeSetup: () => act(async () => connecting.resolve({})),
    phase,
    threadEvent: (event: ThreadEvent) =>
      act(() => {
        client.threadEvents("t1", event);
        base.flush();
      }),
    responses: () => client.callsTo("interaction.respond").map((call) => call.params),
    finishStop: async () => {
      await act(async () => stop.resolve({}));
      state({ session: null, error: null });
    },
    muted,
    closes: () => closes,
    params: (name: string) =>
      client
        .callsTo("user.call")
        .map((call) => call.params as { method: string; params: unknown })
        .filter((call) => call.method === name)
        .map((call) => call.params),
    searchChat: () => act(async () => void (await base.host.commands.run("nav.search"))),
    toggleLive: () => act(async () => void (await base.host.commands.run("live.toggle"))),
  };
}

const lines: LiveLine[] = [
  { role: "assistant", turn: 1, text: "Unasked preamble", final: true },
  { role: "user", turn: 1, text: "First question", final: true },
  { role: "assistant", turn: 2, text: "First reply", final: true },
  { role: "user", turn: 2, text: "Another question", final: true },
  { role: "assistant", turn: 3, text: "Reply in progress", final: false },
];

// spec: UI-1316, UI-1317
test("opens maximized, docks to expose the written thread, and restores both sizes without dropping the call", async () => {
  const ui = setup();
  try {
    await userEvent.type(screen.getByTestId("composer-input"), "Draft before the call");
    await ui.searchChat();
    const search = screen.getByTestId("conversation-search");
    const frame = screen.getByTestId("transcript").closest<HTMLElement>(".omfp-transcript-frame");
    if (frame === null) throw new Error("Missing written transcript");
    await act(async () => fireEvent.click(screen.getByTestId("live-mic")));
    expect(screen.getByTestId("live-mute").hasAttribute("disabled")).toBe(true);
    await ui.completeSetup();
    ui.phase("listening", lines);

    const panel = screen.getByTestId("live-panel");
    const transcript = screen.getByRole("region", { name: "Voice transcript" });
    const shownLines = () => [...transcript.querySelectorAll("p")].map((row) => row.textContent);
    expect(document.activeElement?.getAttribute("data-testid")).toBe("live-panel");
    expect(panel.dataset.size).toBe("maximized");
    expect(getComputedStyle(frame).display).toBe("none");
    expect(getComputedStyle(search).display).toBe("none");
    expect(Boolean(screen.queryByTestId("composer-input"))).toBe(false);
    expect(shownLines()).toEqual(lines.slice(1).map((line) => line.text));
    const turns = [...transcript.querySelectorAll("article")];
    expect(turns.map((turn) => turn.getAttribute("aria-label"))).toEqual(["You", "Assistant", "You", "Assistant"]);
    expect(turns.map((turn) => getComputedStyle(turn).textAlign)).toEqual(["end", "start", "end", "start"]);
    expect(transcript.tabIndex).toBe(0);
    expect(transcript.nextElementSibling?.matches(".omfp-spectrum, .omfp-voice-meter")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Dock voice panel" }));
    expect(panel.dataset.size).toBe("docked");
    expect(Boolean(screen.queryByTestId("composer-input"))).toBe(false);
    expect(shownLines()).toEqual(lines.slice(1).map((line) => line.text));
    fireEvent.click(screen.getByRole("button", { name: "Maximize voice panel" }));
    expect(panel.dataset.size).toBe("maximized");
    expect(ui.params("live.connect")).toHaveLength(1);
    expect(ui.params("live.stop")).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Dock voice panel" }));
    fireEvent.click(screen.getByTestId("live-end"));
    expect(ui.params("live.stop")).toEqual([{ threadId: "t1" }]);
    expect(ui.closes()).toBe(1);
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("Draft before the call");
    await ui.finishStop();
    await ui.toggleLive();
    expect(screen.getByTestId("live-panel").dataset.size).toBe("maximized");
  } finally {
    ui.dispose();
  }
});

// spec: UI-070, UI-1318
test.each([false, true])("pending approval exposes the thread during a call (already docked: %s)", async (docked) => {
  const ui = setup();
  try {
    await ui.toggleLive();
    await ui.completeSetup();
    ui.phase("working", lines);
    const panel = screen.getByTestId("live-panel");
    if (docked) fireEvent.click(screen.getByRole("button", { name: "Dock voice panel" }));
    expect(panel.dataset.size).toBe(docked ? "docked" : "maximized");
    ui.threadEvent({
      kind: "interaction",
      request: { id: "approval", method: "select", title: "Allow tool: bash", options: ["Approve", "Deny"] },
    });
    expect(panel.dataset.size).toBe("docked");
    expect(screen.getByRole("button", { name: "Maximize voice panel" }).hasAttribute("disabled")).toBe(true);
    // happy-dom caches the old :has() match when size changes. The docked state exposes the written frame
    // in the browser; assert that the original interaction is still wired to its normal response action.
    await userEvent.click(screen.getByText("Approve", { selector: '[data-testid="interaction-option"]' }));
    expect(ui.responses()).toEqual([{ threadId: "t1", interactionId: "approval", response: { value: "Approve" } }]);
    ui.threadEvent({ kind: "interaction_resolved", id: "approval", resolution: { by: "client", client: "test" } });
    expect(panel.dataset.size).toBe(docked ? "docked" : "maximized");
    expect(document.activeElement === panel).toBe(true);
    expect(ui.params("live.connect")).toHaveLength(1);
    expect(ui.params("live.stop")).toEqual([]);
  } finally {
    ui.dispose();
  }
});

// spec: UI-1318
test.each([false, true])(
  "focus follows the restored layout after an external resolution (docked: %s)",
  async (docked) => {
    const ui = setup();
    try {
      await ui.toggleLive();
      await ui.completeSetup();
      ui.phase("working", lines);
      if (docked) fireEvent.click(screen.getByRole("button", { name: "Dock voice panel" }));
      ui.threadEvent({
        kind: "interaction",
        request: { id: "approval", method: "select", title: "Allow tool: bash", options: ["Approve", "Deny"] },
      });
      const transcript = screen.getByTestId("transcript");
      transcript.focus();
      expect(document.activeElement === transcript).toBe(true);
      ui.threadEvent({ kind: "interaction_resolved", id: "approval", resolution: { by: "client", client: "other" } });
      expect(document.activeElement === (docked ? transcript : screen.getByTestId("live-panel"))).toBe(true);
    } finally {
      ui.dispose();
    }
  },
);

// spec: UI-070, UI-1318
test("an existing approval holds focus and opens the live panel docked", async () => {
  const ui = setup();
  try {
    ui.threadEvent({
      kind: "interaction",
      request: { id: "approval", method: "select", title: "Allow tool: bash", options: ["Approve", "Deny"] },
    });
    const approve = screen.getByText("Approve", { selector: '[data-testid="interaction-option"]' });
    await ui.toggleLive();
    expect(screen.getByTestId("live-panel").dataset.size).toBe("docked");
    expect(screen.getByTestId("live-panel").dataset.pendingInput).toBe("true");
    expect(approve.closest(".omfp-transcript-frame")).not.toBeNull();
    expect(document.activeElement === approve).toBe(true);
  } finally {
    ui.dispose();
  }
});

// spec: UI-1316, UI-1317
test("the spectrum has bottom spacing before the first voice line", async () => {
  const ui = setup();
  try {
    await ui.toggleLive();
    expect(getComputedStyle(screen.getByRole("meter")).marginBlockStart).toBe("auto");
    expect(screen.queryByRole("region", { name: "Voice transcript" })).toBeNull();
  } finally {
    ui.dispose();
  }
});

// spec: UI-1317
test("follows growing Codex turns at the end but not when reading older lines", async () => {
  const ui = setup();
  try {
    await ui.toggleLive();
    await ui.completeSetup();
    ui.phase("speaking", lines);
    const transcript = screen.getByRole("region", { name: "Voice transcript" });
    let height = 300;
    Object.defineProperties(transcript, {
      clientHeight: { value: 100 },
      scrollHeight: { get: () => height },
    });
    const grow = (value: string) =>
      ui.phase(
        "speaking",
        lines.map((line) => (line.final ? line : { ...line, text: value })),
      );
    grow("Reply growing");
    expect(transcript.scrollTop).toBe(200);

    transcript.scrollTop = 40;
    fireEvent.scroll(transcript);
    height = 350;
    grow("Reply growing further");
    expect(transcript.scrollTop).toBe(40);

    transcript.scrollTop = 243;
    fireEvent.scroll(transcript);
    height = 400;
    grow("Reply growing even further");
    expect(transcript.scrollTop).toBe(300);
  } finally {
    ui.dispose();
  }
});

// spec: UI-182, UI-1317
test("a call held in another window shows its scrollable transcript and End, but no spectrum or layout toggle", () => {
  const ui = setup();
  try {
    ui.phase("listening", [], 2);
    expect(screen.queryByRole("region", { name: "Voice transcript" })).toBeNull();
    ui.phase("listening", lines, 2);
    expect(screen.getByTestId("live-panel").dataset.view).toBe("elsewhere");
    expect(screen.getByTestId("live-panel").dataset.size).toBeUndefined();
    expect(screen.queryByRole("meter")).toBeNull();
    expect(Boolean(screen.queryByTestId("composer-input"))).toBe(true);
    const transcript = screen.getByRole("region", { name: "Voice transcript" });
    expect([...transcript.querySelectorAll("p")].map((row) => row.textContent)).toEqual(
      lines.slice(1).map((line) => line.text),
    );
    fireEvent.click(screen.getByTestId("live-end"));
    expect(ui.params("live.stop")).toEqual([{ threadId: "t1" }]);
  } finally {
    ui.dispose();
  }
});

// spec: UI-182, UI-183, UI-1315
test(":live, the microphone button, and Space mute or resume; Escape ends", async () => {
  const ui = setup();
  try {
    await ui.toggleLive();
    await ui.completeSetup();
    ui.phase("listening", lines);
    const panel = screen.getByTestId("live-panel");
    const mic = screen.getByRole("button", { name: "Mute" });
    expect(mic.getAttribute("aria-pressed")).toBe("false");

    await ui.toggleLive();
    expect(mic.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(mic);
    expect(mic.getAttribute("aria-pressed")).toBe("false");
    fireEvent.keyDown(panel, { key: " " });
    expect(mic.getAttribute("aria-pressed")).toBe("true");
    await ui.toggleLive();
    expect(mic.getAttribute("aria-pressed")).toBe("false");
    expect(ui.muted).toEqual([true, false, true, false]);
    expect(ui.params("live.mute")).toEqual([true, false, true, false].map((muted) => ({ threadId: "t1", muted })));
    expect(ui.params("live.connect")).toHaveLength(1);
    expect(ui.params("live.stop")).toEqual([]);
    expect(screen.getByText("Reply in progress").textContent).toBe("Reply in progress");

    fireEvent.keyDown(panel, { key: "Escape" });
    expect(ui.params("live.stop")).toEqual([{ threadId: "t1" }]);
    expect(ui.closes()).toBe(1);
    expect(screen.queryByTestId("live-panel")).toBeNull();
  } finally {
    ui.dispose();
  }
});
