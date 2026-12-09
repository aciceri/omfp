/** L4: opt-in Claude speech in the shared live voice composer and panel (UI-1300). */

import { afterEach, expect, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { callUser, type InitApi, SELECTED_THREAD } from "omfp/sdk";
import { ComposerWidget } from "../../../../app/src/widgets/chat/index.ts";
import { thread, workspace } from "../../../../app/test/support/fixtures.ts";
import { FakeClient, renderWithHost, testHost } from "../../../../app/test/support/host.tsx";
import type { LiveLine, LivePhase, LiveThread } from "../../../src/live/types.ts";
import { installClaudeLive } from "../../../src/live/window/claude.tsx";
import { claudeClientMedia } from "../../../src/live/window/claude-client-media.ts";
import type { ClaudeMedia } from "../../../src/live/window/claude-media.ts";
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
  const commands = new Map<string, Parameters<InitApi["command"]>[0]>();
  const rpc = (name: string) =>
    client.callsTo("user.call").filter((call) => (call.params as { method: string }).method === name);
  const params = (name: string) => rpc(name).map((call) => (call.params as { params: unknown }).params);
  const playback = Promise.withResolvers<{ events: object[] }>();
  const nextPlayback = Promise.withResolvers<{ events: object[] }>();
  const laterPoll = Promise.withResolvers<{ events: object[] }>();
  const interrupt = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const polls = [playback, nextPlayback, laterPoll];
  client.answers.set("user.call", (raw) => {
    switch ((raw as { method: string }).method) {
      case "live.state":
        return { session: null, error: null };
      case "live.claude.playback":
        return polls.shift()?.promise ?? new Promise(() => {});
      case "live.claude.interrupt":
        return interrupt.promise;
      case "live.claude.finish":
        return finish.promise;
      default:
        return {};
    }
  });
  const ops: string[] = [];
  let discarded = 0;
  const drained = Promise.withResolvers<void>();
  let capture = false;
  let bargeIn: (() => void) | undefined;
  let sink: Parameters<ClaudeMedia["setSink"]>[0] | undefined;
  const microphone: ClaudeMedia = {
    source: SILENT_SOURCE,
    setSink: (next) => {
      sink = next;
    },
    setCaptureEnabled: (enabled) => {
      capture = enabled;
    },
    setBargeIn: (next) => {
      bargeIn = next;
    },
    discardBargeInAudio: () => {
      discarded++;
    },
    stopPlayback: () => {
      ops.push("interrupt");
    },
    playOpus: (packet) => {
      ops.push(packet);
    },
    finishPlayback: () => {
      ops.push("drain");
      return drained.promise;
    },
    close: () => {
      ops.push("close");
    },
  };
  const dispose = installClaudeLive(
    {
      host: base.host,
      composer: (next) => base.host.composer.add(next),
      command: (command: Parameters<InitApi["command"]>[0]) => {
        commands.set(command.id, command);
        return () => {};
      },
      callUser: (method, params) => callUser(base.host, method, params),
    } as InitApi,
    claudeClientMedia(
      async () => microphone,
      () => "audio",
    ),
  );
  document.documentElement.dataset.motion = "reduced";
  renderWithHost(<ComposerWidget />, base);
  const phase = (value: LivePhase, transcript: LiveLine[] = [], window = 1, dictationReady = value === "listening") => {
    const data: LiveThread = {
      session: {
        owner: { client: "test", window },
        backend: "claude",
        phase: value,
        context_end: 0,
        transcript,
        dictationReady,
      },
      error: null,
    };
    act(() =>
      client.transient({ type: "transient", topic: "thread/t1", event: { kind: "signal", name: "live", data } }),
    );
  };
  return {
    dispose: () => act(dispose),
    phase,
    params,
    capture: () => capture,
    detector: () => bargeIn,
    interrupt,
    finish,
    send: () => sink?.("AA=="),
    ops,
    discarded: () => discarded,
    drained,
    playback,
    nextPlayback,
    laterPoll,
    commands,
    client,
  };
}

// spec: UI-1300
test("the Claude live panel leaves the regular composer available for text beneath it", async () => {
  const ui = setup();
  try {
    await act(async () => {
      fireEvent.click(screen.getByTestId("live-mic"));
    });
    ui.phase("listening");
    expect(
      screen.getByTestId("live-panel").compareDocumentPosition(screen.getByTestId("composer-input")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await userEvent.click(screen.getByTestId("composer-input"));
    await userEvent.keyboard("Text while speaking{Enter}");
    expect(ui.client.callsTo("thread.prompt").map(({ params }) => params)).toEqual([
      { threadId: "t1", text: "Text while speaking" },
    ]);
    expect(ui.params("live.stop")).toEqual([]);
  } finally {
    ui.dispose();
  }
});

// spec: UI-1300
test("the existing mic and panel show partial speech, gate capture and finish only the utterance", async () => {
  const ui = setup();
  try {
    await act(async () => {
      fireEvent.click(screen.getByTestId("live-mic"));
    });
    expect(ui.params("live.claude.connect")).toEqual([{ threadId: "t1" }]);
    expect(ui.params("live.connect")).toEqual([]);
    expect(ui.capture()).toBe(false);
    ui.phase("listening", [], 2);
    expect(ui.capture()).toBe(false);
    const partial = { role: "user" as const, turn: 1, text: "A partial dictation", final: false };
    ui.phase("listening", [partial]);
    expect(screen.getByTestId("live-panel").textContent).toContain(partial.text);
    expect(screen.getByLabelText("Voice level")).toBeTruthy();
    expect(ui.capture()).toBe(true);
    await ui.send();
    expect(ui.params("live.claude.audio")).toEqual([{ threadId: "t1", audio: "AA==" }]);

    fireEvent.click(screen.getByTestId("live-mute"));
    expect(ui.capture()).toBe(false);
    expect(ui.params("live.mute")).toEqual([{ threadId: "t1", muted: true }]);
    fireEvent.click(screen.getByTestId("live-mute"));
    expect(ui.capture()).toBe(false);
    ui.phase("listening");
    expect(ui.capture()).toBe(true);
    ui.phase("working");
    expect(ui.capture()).toBe(false);
    await ui.send();
    expect(ui.params("live.claude.audio")).toHaveLength(1);
    ui.phase("listening", [partial]);
    fireEvent.click(screen.getByTestId("live-finish"));
    expect(ui.params("live.claude.finish")).toEqual([{ threadId: "t1" }]);
    expect(ui.capture()).toBe(false);
    expect(ui.params("live.stop")).toEqual([]);
    expect(ui.commands.get("live.claude.finish")?.aliases).toEqual(["live-finish"]);
    expect(ui.commands.has("live.voice")).toBe(false);
    const login = ui.commands.get("live.claude.login");
    expect(login?.aliases).toEqual(["claude-login"]);
    await login?.run([]);
    expect(ui.params("live.claude.login")).toEqual([{}]);
    fireEvent.click(screen.getByTestId("live-end"));
    expect(ui.params("live.stop")).toEqual([{ threadId: "t1" }]);
    expect(ui.capture()).toBe(false);
    expect(ui.ops).toEqual(["close"]);
  } finally {
    ui.dispose();
  }
});

// spec: UI-1300
test("the microphone stays idle during speech and playback is acknowledged only after it drains", async () => {
  const ui = setup();
  try {
    await act(async () => {
      fireEvent.click(screen.getByTestId("live-mic"));
    });
    expect(ui.params("live.claude.playback")).toEqual([{ threadId: "t1" }]);
    ui.phase("speaking");
    expect(ui.capture()).toBe(false);
    ui.playback.resolve({
      events: [{ type: "audio", audio: "one" }, { type: "audio", audio: "two" }, { type: "end" }],
    });
    await waitFor(() => expect(ui.ops).toEqual(["one", "two", "drain"]));
    expect(ui.params("live.claude.played")).toEqual([]);
    ui.drained.resolve();
    await waitFor(() => expect(ui.params("live.claude.played")).toHaveLength(1));
    expect(ui.capture()).toBe(false);
    ui.phase("listening");
    expect(ui.capture()).toBe(true);
  } finally {
    ui.dispose();
  }
});

// spec: UI-1302
test("busy capture requires authoritative readiness and stays paused for mute and finalization", async () => {
  const ui = setup();
  try {
    await act(async () => fireEvent.click(screen.getByTestId("live-mic")));
    ui.phase("working", [], 1, true);
    expect(ui.capture()).toBe(true);
    await ui.send();
    expect(ui.params("live.claude.audio")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("live-mute"));
    ui.phase("working", [], 1, false);
    await ui.send();
    expect(ui.capture()).toBe(false);
    fireEvent.click(screen.getByTestId("live-mute"));
    expect(ui.capture()).toBe(false);
    ui.phase("listening");
    expect(ui.capture()).toBe(true);
    fireEvent.click(screen.getByTestId("live-finish"));
    expect(ui.capture()).toBe(false);
    ui.phase("working", [], 1, false);
    await act(async () => ui.finish.resolve());
    expect(ui.capture()).toBe(false);
    await ui.send();
    expect(ui.params("live.claude.audio")).toHaveLength(1);
    ui.phase("working", [], 1, true);
    expect(ui.capture()).toBe(true);
  } finally {
    ui.dispose();
  }
});

// spec: UI-1302
test("barge-in disarms on mute and never acknowledges the abandoned playback drain", async () => {
  const ui = setup();
  try {
    await act(async () => fireEvent.click(screen.getByTestId("live-mic")));
    ui.phase("speaking", [], 1, true);
    expect(ui.capture()).toBe(false);
    await act(async () => ui.playback.resolve({ events: [{ type: "audio", audio: "packet" }, { type: "end" }] }));
    expect(ui.ops).toEqual(["packet", "drain"]);
    expect(ui.capture()).toBe(false);
    await ui.send();
    expect(ui.params("live.claude.audio")).toEqual([]);
    expect(typeof ui.detector()).toBe("function");
    const previousDiscards = ui.discarded();
    fireEvent.click(screen.getByTestId("live-mute"));
    expect(ui.detector()).toBeUndefined();
    fireEvent.click(screen.getByTestId("live-mute"));
    ui.phase("speaking", [], 1, true);
    const trigger = ui.detector();
    expect(typeof trigger).toBe("function");
    trigger?.();
    trigger?.();
    expect(ui.ops).toEqual(["packet", "drain", "interrupt"]);
    expect(ui.discarded()).toBe(previousDiscards + 1);
    expect(ui.params("live.claude.interrupt")).toEqual([{ threadId: "t1" }]);

    ui.phase("working", [], 1, true);
    expect(ui.capture()).toBe(false);
    await act(async () => ui.drained.resolve());
    expect(ui.params("live.claude.played")).toEqual([]);
    expect(ui.params("live.claude.playback")).toHaveLength(1);
    await act(async () => ui.interrupt.resolve());
    expect(ui.capture()).toBe(true);
    expect(ui.params("live.claude.playback")).toHaveLength(2);
  } finally {
    ui.dispose();
  }
});

// spec: UI-1302
test("barge-in retires an in-flight playback poll before requesting more audio", async () => {
  const ui = setup();
  try {
    await act(async () => fireEvent.click(screen.getByTestId("live-mic")));
    ui.phase("speaking");
    await act(async () => ui.playback.resolve({ events: [{ type: "audio", audio: "first" }] }));
    await waitFor(() => expect(ui.params("live.claude.playback")).toHaveLength(2));
    ui.detector()?.();
    expect(ui.ops).toEqual(["first", "interrupt"]);
    expect(ui.params("live.claude.interrupt")).toEqual([]);
    ui.phase("working", [], 1, true); // A readiness update from before the interrupt request is stale.
    await act(async () => ui.nextPlayback.resolve({ events: [{ type: "audio", audio: "stale" }, { type: "end" }] }));
    expect(ui.params("live.claude.interrupt")).toEqual([{ threadId: "t1" }]);
    expect(ui.ops).toEqual(["first", "interrupt"]);
    expect(ui.params("live.claude.playback")).toHaveLength(2);
    expect(ui.params("live.claude.played")).toEqual([]);
    await act(async () => ui.interrupt.resolve());
    expect(ui.params("live.claude.playback")).toHaveLength(3);
    expect(ui.capture()).toBe(false);
    const previousDiscards = ui.discarded();
    await act(async () => ui.laterPoll.resolve({ events: [{ type: "audio", audio: "new" }, { type: "end" }] }));
    expect(ui.ops).toEqual(["first", "interrupt", "new", "drain"]);
    expect(ui.discarded()).toBe(previousDiscards + 1);
    expect(ui.params("live.claude.played")).toEqual([]);
    await act(async () => ui.drained.resolve());
    expect(ui.params("live.claude.played")).toEqual([{ threadId: "t1" }]);
  } finally {
    ui.dispose();
  }
});

// spec: UI-1306
test.each([false, true])("barge-in diagnostics emit only fixed lifecycle markers (enabled: %s)", async (enabled) => {
  const ui = setup();
  const scope = globalThis as typeof globalThis & { __omfpClaudeVoiceDiagnostics?: boolean };
  const debug = spyOn(console, "debug").mockImplementation(() => {});
  try {
    await act(async () => fireEvent.click(screen.getByTestId("live-mic")));
    ui.phase("speaking");
    await act(async () => ui.playback.resolve({ events: [{ type: "audio", audio: "never logged" }, { type: "end" }] }));
    expect(debug.mock.calls.filter(([name]) => name === "[omfp Claude voice]")).toEqual([]);
    if (enabled) scope.__omfpClaudeVoiceDiagnostics = true;
    ui.detector()?.();
    await act(async () => ui.interrupt.resolve());
    ui.phase("listening");
    expect(debug.mock.calls.filter(([name]) => name === "[omfp Claude voice]")).toEqual(
      enabled
        ? [
            ["[omfp Claude voice]", "barge-detected"],
            ["[omfp Claude voice]", "playback-stopped"],
            ["[omfp Claude voice]", "dictation-ready"],
          ]
        : [],
    );
  } finally {
    delete scope.__omfpClaudeVoiceDiagnostics;
    debug.mockRestore();
    ui.dispose();
  }
});

// spec: UI-1300
test("ending the call during playback does not acknowledge the abandoned reply", async () => {
  const ui = setup();
  try {
    await act(async () => {
      fireEvent.click(screen.getByTestId("live-mic"));
    });
    ui.phase("speaking");
    ui.playback.resolve({ events: [{ type: "audio", audio: "packet" }, { type: "end" }] });
    await waitFor(() => expect(ui.ops).toEqual(["packet", "drain"]));
    fireEvent.click(screen.getByTestId("live-end"));
    await act(async () => ui.drained.resolve());
    expect(ui.ops).toEqual(["packet", "drain", "close"]);
    expect(ui.params("live.claude.played")).toEqual([]);
    expect(ui.params("live.stop")).toEqual([{ threadId: "t1" }]);
  } finally {
    ui.dispose();
  }
});
