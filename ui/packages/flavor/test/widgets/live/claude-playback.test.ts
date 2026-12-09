/** Claude spoken progress follows the owner's local media, not daemon transcript or packet arrival (UI-1312). */
import { expect, test } from "bun:test";
import { SELECTED_THREAD } from "omfp/sdk";
import { FakeClient, testHost } from "../../../../app/test/support/host.tsx";
import { claudeClientMedia } from "../../../src/live/window/claude-client-media.ts";
import type { ClaudeMedia } from "../../../src/live/window/claude-media.ts";
import { LiveClient } from "../../../src/live/window/client.ts";
import { SILENT_SOURCE } from "../../../src/live/window/spectrum.tsx";

// spec: UI-1312
test("retains an interrupted turn's last media sample and gives completion only to the next drained turn", async () => {
  const client = new FakeClient();
  const base = testHost(client);
  client.connected();
  base.host.window.set(SELECTED_THREAD, "t1");
  base.flush();
  const oldDrain = Promise.withResolvers<void>();
  const newDrain = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<void>();
  const oldStarted = Promise.withResolvers<void>();
  const newStarted = Promise.withResolvers<void>();
  const played = Promise.withResolvers<void>();
  const replies = [
    {
      events: [
        { type: "audio", audio: "old", turn: 8 },
        { type: "end", turn: 8 },
      ],
    },
    {
      events: [
        { type: "audio", audio: "new", turn: 10 },
        { type: "end", turn: 10 },
      ],
    },
  ];
  client.answers.set("user.call", (raw) => {
    switch ((raw as { method: string }).method) {
      case "live.state":
        return { session: null, error: null };
      case "live.claude.playback":
        return replies.shift() ?? new Promise(() => {});
      case "live.claude.interrupt":
        return interrupted.promise;
      case "live.claude.played":
        played.resolve();
        return {};
      default:
        return {};
    }
  });
  let barge: (() => void) | undefined;
  let packet = "";
  let progress: ReturnType<ClaudeMedia["playbackProgress"]>;
  const microphone: ClaudeMedia = {
    source: SILENT_SOURCE,
    setSink() {},
    setCaptureEnabled() {},
    finishCapture: async () => true,
    setBargeIn(listener) {
      barge = listener;
    },
    discardBargeInAudio() {},
    playCue() {},
    stopCues() {},
    playOpus(next) {
      packet = next;
      progress = undefined;
    },
    playbackProgress: () => progress,
    finishPlayback() {
      if (packet === "old") {
        oldStarted.resolve();
        return oldDrain.promise;
      }
      newStarted.resolve();
      return newDrain.promise;
    },
    stopPlayback() {
      progress = undefined;
    },
    close() {},
  };
  const live = new LiveClient(
    base.host,
    claudeClientMedia(
      async () => microphone,
      () => "audio",
    ),
  );
  try {
    await live.start("t1");
    await oldStarted.promise;
    client.transient({
      type: "transient",
      topic: "thread/t1",
      event: {
        kind: "signal",
        name: "live",
        data: {
          session: {
            owner: { client: "test", window: 1 },
            backend: "claude",
            phase: "speaking",
            transcript: [],
            context_end: 0,
          },
          error: null,
        },
      },
    });
    const first = live.getSnapshot().playback;
    expect(first?.[8]).toEqual({ state: "playing", elapsedMs: 0 });
    const tick = Promise.withResolvers<void>();
    const unsubscribe = live.subscribe(() => {
      if (live.getSnapshot().playback?.[8]?.elapsedMs === 250) tick.resolve();
    });
    progress = { elapsedMs: 250 };
    await tick.promise;
    unsubscribe();
    expect(live.getSnapshot().playback?.[8]).toEqual({ state: "playing", elapsedMs: 250 });
    progress = { elapsedMs: 325, totalMs: 640 };
    expect(barge).toBeFunction();
    barge?.();
    expect(first?.[8]).toEqual({ state: "playing", elapsedMs: 0 });
    expect(live.getSnapshot().playback?.[8]).toEqual({ state: "interrupted", elapsedMs: 325, totalMs: 640 });
    oldDrain.resolve();
    interrupted.resolve();
    await newStarted.promise;
    expect(live.getSnapshot().playback?.[10]).toEqual({ state: "playing", elapsedMs: 0 });
    progress = { elapsedMs: 450, totalMs: 450 };
    newDrain.resolve();
    await played.promise;
    expect(live.getSnapshot().playback).toEqual({
      8: { state: "interrupted", elapsedMs: 325, totalMs: 640 },
      10: { state: "completed", elapsedMs: 450, totalMs: 450 },
    });
    await live.start("t1");
    expect(live.getSnapshot().playback).toBeUndefined();
  } finally {
    live.dispose();
  }
});
