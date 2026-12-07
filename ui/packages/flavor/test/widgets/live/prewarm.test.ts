/** The opt-in window prewarm: preparation never asks for a microphone (UI-1606). */

import { describe, expect, test } from "bun:test";
import { SELECTED_THREAD } from "omfp/sdk";
import { testHost } from "../../../../app/test/support/host.tsx";
import { LiveClient } from "../../../src/live/window/client.ts";
import type { LiveMedia, WarmLiveLink } from "../../../src/live/window/media.ts";
import { SILENT_SOURCE } from "../../../src/live/window/spectrum.tsx";

function fixture(activationFails = false, preparedReady = true) {
  const { host, client } = testHost();
  const steps: string[] = [];
  host.window.set(SELECTED_THREAD, "t1");
  const link: WarmLiveLink = {
    offer: "offer",
    source: SILENT_SOURCE,
    async answer() {},
    context() {},
    ready() {
      steps.push("unmute");
    },
    setMuted() {},
    close() {
      steps.push("close");
    },
    readyToActivate: () => preparedReady,
    async waitUntilReady() {},
    async attach() {
      steps.push("microphone");
    },
  };
  const media: LiveMedia = {
    support: () => "webrtc",
    now: () => 0,
    async prepare() {
      steps.push("synthetic");
      return link;
    },
    async open() {
      steps.push("cold");
      return link;
    },
  };
  client.answers.set("user.call", (raw) => {
    const { method } = raw as { method: string };
    switch (method) {
      case "live.prepare":
        return { sdpAnswer: "prepare-answer" };
      case "live.activate":
        steps.push("activate");
        return activationFails ? Promise.reject(new Error("expired")) : { context: [] };
      case "live.discard":
        steps.push("discard");
        return {};
      case "live.connect":
        return { sdpAnswer: "connect-answer", voice: "sol", context: [] };
      case "live.state":
        return { session: null, error: null };
      default:
        return {};
    }
  });
  return { host, live: new LiveClient(host, media), steps };
}

describe("live prewarm", () => {
  // spec: UI-1606
  test("opens the microphone only on Start, reusing the explicitly prepared peer", async () => {
    const { live, steps } = fixture();
    try {
      expect(await live.prewarm("t1")).toBe(true);
      expect(steps).toEqual(["synthetic"]);
      await live.start("t1");
      expect(steps).toEqual(["synthetic", "microphone", "activate", "unmute"]);
      expect(live.getSnapshot().local).toMatchObject({ kind: "running", connected: true });
    } finally {
      live.dispose();
    }
  });

  // spec: UI-1606
  test("an expired preparation falls back to cold start", async () => {
    const { live, steps } = fixture(true);
    try {
      await live.prewarm("t1");
      await live.start("t1");
      expect(steps).toEqual(["synthetic", "microphone", "activate", "close", "discard", "cold"]);
      expect(live.getSnapshot().local.kind).toBe("running");
    } finally {
      live.dispose();
    }
  });

  // spec: UI-1606
  test("pressing Start while prewarming is still connecting starts a normal call", async () => {
    const { live, steps } = fixture(false, false);
    try {
      await live.prewarm("t1");
      await live.start("t1");
      expect(steps).toEqual(["synthetic", "close", "discard", "cold"]);
    } finally {
      live.dispose();
    }
  });

  // spec: UI-1606
  test("changing thread discards the preparation without using a microphone", async () => {
    const { host, live, steps } = fixture();
    try {
      await live.prewarm("t1");
      host.window.set(SELECTED_THREAD, "t2");
      expect(steps).toEqual(["synthetic", "close", "discard"]);
      await live.start("t2");
      expect(steps.at(-1)).toBe("cold");
    } finally {
      live.dispose();
    }
  });
});
