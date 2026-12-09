/** L4: opt-in Claude speech in the shared live voice composer and panel (UI-1300). */

import { afterEach, expect, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { callUser, type InitApi, SELECTED_THREAD } from "omfp/sdk";
import { ChatWidget } from "../../../../app/src/widgets/chat/index.ts";
import { thread, workspace } from "../../../../app/test/support/fixtures.ts";
import { FakeClient, renderWithHost, testHost } from "../../../../app/test/support/host.tsx";
import type { LiveLine, LivePhase, LiveThread } from "../../../src/live/types.ts";
import { installClaudeLive } from "../../../src/live/window/claude.tsx";
import { claudeClientMedia } from "../../../src/live/window/claude-client-media.ts";
import type { ClaudeMedia } from "../../../src/live/window/claude-media.ts";
import type { LiveMediaOptions } from "../../../src/live/window/media.ts";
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
  const cues: string[] = [];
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
    finishCapture: async () => {
      capture = false;
      return true;
    },
    setBargeIn: (next) => {
      bargeIn = next;
    },
    discardBargeInAudio: () => {
      discarded++;
    },
    playCue: (cue) => cues.push(cue),
    stopCues: () => {},
    stopPlayback: () => {
      ops.push("interrupt");
    },
    playOpus: (packet) => {
      ops.push(packet);
    },
    playbackProgress: () => undefined,
    finishPlayback: () => {
      ops.push("drain");
      return drained.promise;
    },
    close: () => {
      ops.push("close");
    },
  };
  let notePlayback: LiveMediaOptions["onPlayback"] | undefined;
  const media = claudeClientMedia(
    async () => microphone,
    () => "audio",
  );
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
    {
      ...media,
      open: (options) => {
        notePlayback = options.onPlayback;
        return media.open(options);
      },
    },
  );
  document.documentElement.dataset.motion = "reduced";
  renderWithHost(<ChatWidget />, base);
  const state = (data: LiveThread) =>
    act(() =>
      client.transient({ type: "transient", topic: "thread/t1", event: { kind: "signal", name: "live", data } }),
    );
  const phase = (
    value: LivePhase,
    transcript: LiveLine[] = [],
    window = 1,
    dictationReady = value === "listening",
    voiceAction?: number,
  ) => {
    state({
      session: {
        owner: { client: "test", window },
        backend: "claude",
        phase: value,
        context_end: 0,
        transcript,
        dictationReady,
        ...(voiceAction === undefined ? {} : { voiceAction }),
      },
      error: null,
    });
  };
  return {
    dispose: () => act(dispose),
    phase,
    state,
    params,
    capture: () => capture,
    detector: () => bargeIn,
    interrupt,
    finish,
    send: () => sink?.("AA=="),
    ops,
    cues,
    discarded: () => discarded,
    drained,
    playback,
    notePlayback: (...args: Parameters<LiveMediaOptions["onPlayback"]>) => act(() => notePlayback?.(...args)),
    nextPlayback,
    laterPoll,
    commands,
    searchChat: () => act(() => void base.host.commands.run("nav.search")),
    toggleLive: () => act(async () => void (await base.host.commands.run("live.toggle"))),
    client,
  };
}

// spec: UI-1300, UI-1309, UI-1311, UI-1312
test("Claude shows the whole transcript maximized or split, and restores the composer draft", async () => {
  const ui = setup();
  try {
    await userEvent.type(screen.getByTestId("composer-input"), "Draft before the call");
    ui.searchChat();
    // happy-dom ignores @layer; unwrap the injected styles so it can evaluate the real selectors.
    const style = document.head.querySelector<HTMLStyleElement>('style[data-omfp="live"]');
    if (!style?.textContent) throw new Error("Missing live styles");
    style.textContent = style.textContent.replace(/^@layer [^\n]+ \{\n([\s\S]*?)^\}\n/gm, "$1");
    const chatSearch = screen.getByTestId("conversation-search");
    const chatTranscript = screen.getByTestId("transcript");
    const frame = chatTranscript.closest<HTMLElement>(".omfp-transcript-frame");
    if (frame === null) throw new Error("Missing transcript frame");
    await act(async () => fireEvent.click(screen.getByTestId("live-mic")));
    expect(Boolean(screen.queryByTestId("composer-input"))).toBe(false);
    const lines: LiveLine[] = [
      // A bounded restore can begin with an assistant turn whose user line was pruned.
      { role: "assistant", turn: 9, text: "Oldest restored reply", final: true },
      { role: "user", turn: 10, text: "Restored question", final: true },
      { role: "assistant", turn: 11, text: "A more recent reply", final: true },
      { role: "user", turn: 12, text: "Current dictation", final: false },
    ];
    ui.phase("listening", lines);
    const panel = screen.getByTestId("live-panel");
    const transcript = screen.getByRole("region", { name: "Voice transcript" });
    const shownLines = () => [...transcript.querySelectorAll("p")].map((row) => row.textContent);
    expect(shownLines()).toEqual(lines.map((line) => line.text));
    expect([...transcript.querySelectorAll("article")].map((turn) => turn.getAttribute("aria-label"))).toEqual([
      "Assistant",
      "You",
      "Assistant",
      "You",
    ]);
    expect(transcript.textContent).toBe(lines.map((line) => line.text).join(""));
    expect(transcript.classList.contains("omfp-live__lines--scroll")).toBe(true);
    expect(transcript.tabIndex).toBe(0);
    expect(transcript.nextElementSibling?.matches(".omfp-spectrum, .omfp-voice-meter")).toBe(true);
    expect(panel.getAttribute("data-size")).toBe("maximized");
    expect(getComputedStyle(frame).display).toBe("none");
    expect(getComputedStyle(chatSearch).display).toBe("none");
    expect(screen.queryByRole("log")).toBeNull();
    const split = screen.getByRole("button", { name: "Split voice panel" });
    fireEvent.click(split);
    expect(panel.getAttribute("data-size")).toBe("split");
    expect(Boolean(screen.queryByTestId("composer-input"))).toBe(false);
    expect(shownLines()).toEqual(lines.map((line) => line.text));
    expect(ui.capture()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Maximize voice panel" }));
    expect(panel.getAttribute("data-size")).toBe("maximized");
    expect(ui.params("live.claude.connect")).toHaveLength(1);
    expect(ui.params("live.stop")).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Split voice panel" }));
    fireEvent.click(screen.getByTestId("live-end"));
    ui.state({ session: null, error: null });
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("Draft before the call");
    await act(async () => fireEvent.click(screen.getByTestId("live-mic")));
    expect(screen.getByTestId("live-panel").getAttribute("data-size")).toBe("maximized");
    expect(Boolean(screen.queryByTestId("composer-input"))).toBe(false);
    expect(ui.client.callsTo("thread.prompt")).toEqual([]);
  } finally {
    ui.dispose();
  }
});

// spec: UI-1311
test("the Claude transcript follows streaming text near the end and stays put while reading earlier lines", async () => {
  const ui = setup();
  try {
    await act(async () => fireEvent.click(screen.getByTestId("live-mic")));
    const turn: LiveLine = { role: "assistant", turn: 3, text: "Reply", final: false };
    ui.phase("speaking", [turn]);
    const transcript = screen.getByRole("region", { name: "Voice transcript" });
    let height = 300;
    Object.defineProperties(transcript, {
      clientHeight: { value: 100 },
      scrollHeight: { get: () => height },
    });
    ui.phase("speaking", [{ ...turn, text: "Reply growing" }]);
    expect(transcript.scrollTop).toBe(200);

    transcript.scrollTop = 40;
    fireEvent.scroll(transcript);
    height = 350;
    ui.phase("speaking", [{ ...turn, text: "Reply growing further" }]);
    expect(transcript.scrollTop).toBe(40);

    transcript.scrollTop = 243;
    fireEvent.scroll(transcript);
    height = 400;
    ui.phase("speaking", [{ ...turn, text: "Reply growing even further" }]);
    expect(transcript.scrollTop).toBe(300);
  } finally {
    ui.dispose();
  }
});

// spec: UI-1312
test("Claude shades only the playing assistant turn and preserves the estimate after interruption", async () => {
  const ui = setup();
  try {
    await act(async () => fireEvent.click(screen.getByTestId("live-mic")));
    const reply = "One two three four five six";
    const response: LiveLine = { role: "assistant", turn: 3, text: reply, final: false };
    const earlier: LiveLine[] = [
      { role: "assistant", turn: 1, text: "Previous reply", final: true },
      { role: "user", turn: 2, text: "My question", final: true },
    ];
    const turns = [...earlier, response];
    ui.phase("speaking", turns);
    const transcript = screen.getByRole("region", { name: "Voice transcript" });
    Object.defineProperties(transcript, { clientHeight: { value: 100 }, scrollHeight: { value: 300 } });
    transcript.scrollTop = 42;
    fireEvent.scroll(transcript);
    const played = () => [...transcript.querySelectorAll(".omfp-live__played")].map((span) => span.textContent?.trim());
    const unread = () => transcript.querySelector(".omfp-live__unread")?.textContent?.trim();
    const messages = () => [...transcript.querySelectorAll("p")].map((row) => row.textContent);
    ui.notePlayback(3, { state: "playing", elapsedMs: 800 });
    expect(played()).toEqual(["One two"]);
    expect(unread()).toBe("three four five six");
    // Learning the duration must not move the already shown boundary back.
    ui.notePlayback(3, { state: "playing", elapsedMs: 800, totalMs: 4800 });
    expect(played()).toEqual(["One two"]);
    ui.notePlayback(3, { state: "playing", elapsedMs: 2400, totalMs: 4800 });
    expect(played()).toEqual(["One two three"]);
    expect(messages()).toEqual(turns.map((line) => line.text));
    expect(transcript.scrollTop).toBe(42);

    ui.notePlayback(3, { state: "interrupted", elapsedMs: 3600, totalMs: 4800 });
    const longer = `${reply} seven eight`;
    const next = { role: "assistant", turn: 5, text: "New reply", final: true } as const;
    ui.phase("speaking", [...earlier, { ...response, text: longer, final: true }, next]);
    expect(played()).toEqual(["One two three"]);
    expect(unread()).toBe("four five six seven eight");
    expect(screen.getByRole("article", { name: "Assistant, Interrupted" })).toBeDefined();
    ui.notePlayback(5, { state: "playing", elapsedMs: 0 });
    expect(unread()).toBe("four five six seven eight");
    expect(transcript.querySelectorAll(".omfp-live__unread")).toHaveLength(2);
    ui.notePlayback(5, { state: "completed", elapsedMs: 1000, totalMs: 1000 });
    expect(transcript.querySelectorAll(".omfp-live__unread")).toHaveLength(1);
    expect(messages()).toEqual(["Previous reply", "My question", longer, "New reply"]);
  } finally {
    ui.dispose();
  }
});

// spec: UI-1311
test("another window's Claude panel shows all retained turns in its scroll region", () => {
  const ui = setup();
  try {
    const lines: LiveLine[] = [
      { role: "assistant", turn: 1, text: "Earlier reply", final: true },
      { role: "user", turn: 2, text: "Next question", final: true },
      { role: "assistant", turn: 3, text: "Latest reply", final: false },
    ];
    ui.phase("speaking", lines, 2);
    expect(screen.getByTestId("live-panel").getAttribute("data-view")).toBe("elsewhere");
    const transcript = screen.getByRole("region", { name: "Voice transcript" });
    expect([...transcript.querySelectorAll("p")].map((row) => row.textContent)).toEqual(lines.map((line) => line.text));
  } finally {
    ui.dispose();
  }
});

// spec: UI-1308
test("the Claude activity label distinguishes searches and delegation, then clears independently of phase", async () => {
  const ui = setup();
  try {
    await act(async () => fireEvent.click(screen.getByTestId("live-mic")));
    const session = {
      owner: { client: "test", window: 1 },
      backend: "claude",
      phase: "working",
      context_end: 0,
      transcript: [],
      dictationReady: true,
    } satisfies NonNullable<LiveThread["session"]>;
    ui.state({ session: { ...session, activity: "search" }, error: null });
    const badge = screen.getByRole("status", { name: "Voice activity" });
    expect(badge.textContent).toBe("Searching the web");
    expect(badge.querySelector("svg")?.getAttribute("data-icon")).toBe("search");
    expect(ui.capture()).toBe(true);
    ui.state({ session: { ...session, phase: "listening", activity: "delegation" }, error: null });
    expect(badge.textContent).toBe("Delegated to the thread");
    expect(badge.querySelector("svg")?.getAttribute("data-icon")).toBe("git-fork");
    expect(screen.getByTestId("live-panel").getAttribute("data-status")).toBe("listening");
    ui.state({ session, error: null });
    expect(screen.getByRole("status", { name: "Voice activity" }).textContent).toBe("");
    expect(screen.getByTestId("live-panel").getAttribute("data-status")).toBe("working");
  } finally {
    ui.dispose();
  }
});

// spec: UI-1315
test.each(["live command", "microphone button"])("%s mutes and resumes the same live voice call", async (control) => {
  const ui = setup();
  const toggle = () =>
    control === "live command" ? ui.toggleLive() : act(async () => fireEvent.click(screen.getByTestId("live-mute")));
  try {
    if (control === "live command") await ui.toggleLive();
    else await act(async () => fireEvent.click(screen.getByTestId("live-mic")));
    const line = { role: "user", turn: 1, text: "Keep this voice conversation", final: true } as const;
    ui.phase("listening", [line]);
    expect(ui.capture()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Split voice panel" }));
    await toggle();
    ui.phase("muted", [line]);
    expect(screen.getByTestId("live-panel").getAttribute("data-status")).toBe("muted");
    expect(screen.getByTestId("live-panel").getAttribute("data-size")).toBe("split");
    expect(screen.getByTestId("live-panel").textContent).toContain(line.text);
    expect(ui.capture()).toBe(false);
    expect(screen.getByRole("button", { name: "Mute", pressed: true })).toBeTruthy();

    await toggle();
    expect(ui.capture()).toBe(false);
    ui.phase("listening", [line]);
    expect(ui.capture()).toBe(true);
    expect(ui.params("live.mute")).toEqual([
      { threadId: "t1", muted: true },
      { threadId: "t1", muted: false },
    ]);
    expect(ui.params("live.claude.connect")).toEqual([{ threadId: "t1" }]);
    expect(ui.params("live.stop")).toEqual([]);
    expect(ui.ops).not.toContain("close");

    await act(async () => fireEvent.click(screen.getByTestId("live-end")));
    expect(ui.params("live.stop")).toEqual([{ threadId: "t1" }]);
    expect(ui.ops).toContain("close");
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
    await act(async () => fireEvent.click(screen.getByTestId("live-finish")));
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

// spec: UI-1307
test("ready cues follow real capture transitions, not foreign owners or playback drain signals", async () => {
  const ui = setup();
  try {
    await act(async () => fireEvent.click(screen.getByTestId("live-mic")));
    ui.phase("listening", [], 2);
    ui.phase("connecting");
    expect(ui.cues).toEqual([]);
    ui.phase("listening");
    expect(ui.capture()).toBe(true);
    ui.phase("listening");
    expect(ui.cues).toEqual(["ready"]);

    ui.phase("speaking");
    await act(async () => ui.playback.resolve({ events: [{ type: "audio", audio: "packet" }, { type: "end" }] }));
    ui.phase("working", [], 1, true);
    expect(ui.capture()).toBe(false);
    expect(ui.cues).toEqual(["ready"]);
    await act(async () => ui.drained.resolve());
    expect(ui.params("live.claude.played")).toHaveLength(1);
    expect(ui.capture()).toBe(true);
    expect(ui.cues).toEqual(["ready", "ready"]);

    fireEvent.click(screen.getByTestId("live-mute"));
    ui.phase("listening");
    expect(ui.capture()).toBe(false);
    expect(ui.cues).toEqual(["ready", "ready"]);
    fireEvent.click(screen.getByTestId("live-end"));
    ui.phase("listening");
    expect(ui.cues).toEqual(["ready", "ready"]);
  } finally {
    ui.dispose();
  }
});

// spec: UI-1307
test("action cues consume increasing owner counters without replay on mute or a fresh browser controller", async () => {
  const ui = setup();
  try {
    await act(async () => fireEvent.click(screen.getByTestId("live-mic")));
    ui.phase("working", [], 2, false, 9);
    ui.phase("working"); // Warm/model activity without an actual voice action.
    expect(ui.cues).toEqual([]);
    ui.phase("working", [], 1, false, 1);
    ui.phase("working", [], 1, false, 1);
    ui.phase("working", [], 1, false, 0);
    ui.phase("working", [], 1, false, 2);
    expect(ui.cues).toEqual(["action", "action"]);

    fireEvent.click(screen.getByTestId("live-mute"));
    ui.phase("muted", [], 1, false, 3);
    fireEvent.click(screen.getByTestId("live-mute"));
    ui.phase("working", [], 1, false, 3);
    expect(ui.cues).toEqual(["action", "action"]);
    ui.phase("working", [], 1, false, 4);
    expect(ui.cues).toEqual(["action", "action", "action"]);

    fireEvent.click(screen.getByTestId("live-end"));
    ui.phase("working", [], 1, false, 5);
    expect(ui.cues).toEqual(["action", "action", "action"]);
    ui.state({ session: null, error: null });
    await act(async () => fireEvent.click(screen.getByTestId("live-mic")));
    ui.phase("working", [], 1, false, 4); // First owned snapshot is the new link's baseline, not a notification.
    expect(ui.cues).toEqual(["action", "action", "action"]);
    ui.phase("working", [], 1, false, 5);
    expect(ui.cues).toEqual(["action", "action", "action", "action"]);
  } finally {
    ui.dispose();
  }
});

// spec: UI-1302, UI-1306, UI-1307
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

    // Authoritative readiness can arrive before the interrupt response, but cannot enable uploads yet.
    ui.phase("working", [], 1, true);
    expect(ui.capture()).toBe(false);
    await ui.send();
    expect(ui.params("live.claude.audio")).toEqual([]);
    await act(async () => ui.drained.resolve());
    expect(ui.params("live.claude.played")).toEqual([]);
    expect(ui.params("live.claude.playback")).toHaveLength(1);
    await act(async () => ui.interrupt.resolve());
    expect(ui.capture()).toBe(true);
    expect(ui.params("live.claude.playback")).toHaveLength(2);
    await ui.send();
    expect(ui.params("live.claude.audio")).toEqual([{ threadId: "t1", audio: "AA==" }]);
    expect(ui.cues).toEqual(["ready"]);
    ui.phase("working", [], 1, true);
    expect(ui.cues).toEqual(["ready"]);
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
