/** Automatic foreground prewarm and activation for threads and drafts (UI-1607). */

import { describe, expect, test } from "bun:test";
import { DRAFT_THREAD, SELECTED_THREAD } from "omfp/sdk";
import { testHost } from "../../../../app/test/support/host.tsx";
import { LiveClient } from "../../../src/live/window/client.ts";
import type { LiveMedia, WarmLiveLink } from "../../../src/live/window/media.ts";
import { SILENT_SOURCE } from "../../../src/live/window/spectrum.tsx";

function fixture(activationFails = false, preparedReady = true) {
  const { host, client } = testHost();
  const steps: string[] = [];
  const prepared = Promise.withResolvers<void>();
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
    async waitUntilReady() {
      prepared.resolve();
    },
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
    const { method, params } = raw as { method: string; params: { threadId?: string | null } };
    switch (method) {
      case "live.prepare":
        return { sdpAnswer: "prepare-answer" };
      case "live.activate":
        steps.push(params.threadId === "created" ? "activate-created" : "activate");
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
  return { host, live: new LiveClient(host, media), steps, prepared: prepared.promise };
}

describe("live prewarm", () => {
  // spec: UI-1607
  test.each([false, true])(
    "prepares a draft without creating it, then creates exactly once on Start (expired: %s)",
    async (expired) => {
      const { host, live, steps, prepared } = fixture(expired);
      host.window.set(SELECTED_THREAD, undefined);
      host.window.set(DRAFT_THREAD, { workspaceId: "ws" });
      const stop = live.watchPrewarm(
        () => true,
        () => true,
      );
      try {
        await prepared;
        expect(steps).toEqual(["synthetic"]);
        await live.start({
          async create({ created }) {
            steps.push("create");
            created("created");
            host.window.set(DRAFT_THREAD, undefined);
            host.window.set(SELECTED_THREAD, "created");
            return "created";
          },
          fail: (message) => {
            throw new Error(message);
          },
          shown: () => host.window.get(DRAFT_THREAD) !== undefined,
        });
        expect(steps).toEqual(
          expired
            ? ["synthetic", "microphone", "create", "activate-created", "close", "discard", "cold"]
            : ["synthetic", "microphone", "create", "activate-created", "unmute"],
        );
        expect(live.getSnapshot().local).toMatchObject({ kind: "running", threadId: "created" });
      } finally {
        stop();
        live.dispose();
      }
    },
  );
  // spec: UI-1607
  test("opens the microphone only on Start, reusing the automatically prepared peer", async () => {
    const { live, steps, prepared } = fixture();
    const stop = live.watchPrewarm(
      () => true,
      () => true,
    );
    try {
      await prepared;
      expect(steps).toEqual(["synthetic"]);
      await live.start("t1");
      expect(steps).toEqual(["synthetic", "microphone", "activate", "unmute"]);
      expect(live.getSnapshot().local).toMatchObject({ kind: "running", connected: true });
    } finally {
      stop();
      live.dispose();
    }
  });

  // spec: UI-1607
  test("losing focus discards the connection; returning does not renew the same selection", async () => {
    const { live, steps, prepared } = fixture();
    let focused = true;
    const stop = live.watchPrewarm(
      () => focused,
      () => true,
    );
    try {
      await prepared;
      focused = false;
      window.dispatchEvent(new Event("blur"));
      await Promise.resolve();
      focused = true;
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
      expect(steps).toEqual(["synthetic", "close", "discard"]);
    } finally {
      stop();
      live.dispose();
    }
  });

  // spec: UI-1607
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

  // spec: UI-1607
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

  // spec: UI-1607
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
