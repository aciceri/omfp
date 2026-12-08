/** L4: opt-in Claude speech in the shared live voice composer and panel (UI-1300). */

import { afterEach, expect, test } from "bun:test";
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
  let firstPoll = true;
  client.answers.set("user.call", (raw) => {
    switch ((raw as { method: string }).method) {
      case "live.state":
        return { session: null, error: null };
      case "live.claude.playback": {
        const answer = firstPoll ? playback.promise : nextPlayback.promise;
        firstPoll = false;
        return answer;
      }
      default:
        return {};
    }
  });
  const ops: string[] = [];
  const drained = Promise.withResolvers<void>();
  let capture = false;
  let sink: Parameters<ClaudeMedia["setSink"]>[0] | undefined;
  const microphone: ClaudeMedia = {
    source: SILENT_SOURCE,
    setSink: (next) => {
      sink = next;
    },
    setCaptureEnabled: (enabled) => {
      capture = enabled;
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
  const phase = (value: LivePhase, transcript: LiveLine[] = [], window = 1) => {
    const data: LiveThread = {
      session: { owner: { client: "test", window }, backend: "claude", phase: value, context_end: 0, transcript },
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
    send: () => sink?.("AA=="),
    ops,
    drained,
    playback,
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
