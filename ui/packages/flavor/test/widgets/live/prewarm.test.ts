/** Automatic foreground prewarm and activation for threads and drafts (UI-1607, UI-1608). */

import { describe, expect, jest, test } from "bun:test";
import { DRAFT_THREAD, SELECTED_THREAD } from "omfp/sdk";
import { testHost } from "../../../../app/test/support/host.tsx";
import { LiveClient } from "../../../src/live/window/client.ts";
import type { LiveMedia, WarmLiveLink } from "../../../src/live/window/media.ts";
import { SILENT_SOURCE } from "../../../src/live/window/spectrum.tsx";

function fixture(activationFails = false, delayOffer = false, delayAnswer = false, delayReady = false) {
  const { host, client } = testHost();
  const steps: string[] = [];
  const preparationIds: string[] = [];
  const offer = Promise.withResolvers<void>();
  const offered = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<{ sdpAnswer: string }>();
  const ready = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<void>();
  let peerState: (state: RTCPeerConnectionState) => void = () => {};
  let readyToActivate = !delayReady;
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
    readyToActivate: () => readyToActivate,
    async waitUntilReady() {
      waiting.resolve();
      if (delayReady) await ready.promise;
      readyToActivate = true;
      prepared.resolve();
    },
    async attach() {
      steps.push("microphone");
    },
  };
  const media: LiveMedia = {
    support: () => "webrtc",
    now: () => 0,
    async prepare(onState) {
      steps.push("synthetic");
      peerState = onState;
      if (delayOffer) await offer.promise;
      return link;
    },
    async open() {
      steps.push("cold");
      return link;
    },
  };
  client.answers.set("user.call", (raw) => {
    const { method, params } = raw as { method: string; params: { threadId?: string | null; preparationId: string } };
    switch (method) {
      case "live.prepare":
        preparationIds.push(params.preparationId);
        offered.resolve();
        return delayAnswer ? answer.promise : { sdpAnswer: "prepare-answer" };
      case "live.activate":
        preparationIds.push(params.preparationId);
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
  return {
    host,
    live: new LiveClient(host, media),
    steps,
    preparationIds,
    offer,
    offered: offered.promise,
    answer,
    ready,
    waiting: waiting.promise,
    prepared: prepared.promise,
    peerState: (state: RTCPeerConnectionState) => peerState(state),
  };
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

  // spec: UI-1608
  test("Start before there is a local offer opens the cold mic in the press", async () => {
    const { live, offer, steps, preparationIds } = fixture(false, true);
    try {
      const prewarm = live.prewarm("t1");
      const start = live.start("t1");
      expect(steps).toEqual(["synthetic", "discard", "cold"]);
      offer.resolve();
      await start;
      expect(await prewarm).toBe(false);
      expect(preparationIds).toEqual([]);
      expect(steps).toEqual(["synthetic", "discard", "cold", "close"]);
    } finally {
      live.dispose();
    }
  });

  // spec: UI-1608
  test("Start takes the automatically prepared offer in the press and waits for that peer", async () => {
    const { live, offered, answer, waiting, ready, peerState, steps, preparationIds } = fixture(
      false,
      false,
      true,
      true,
    );
    const stop = live.watchPrewarm(
      () => true,
      () => true,
    );
    try {
      await offered;
      const start = live.start("t1");
      expect(steps).toEqual(["synthetic", "microphone"]);
      answer.resolve({ sdpAnswer: "prepare-answer" });
      await waiting;
      peerState("connected");
      expect(steps).toEqual(["synthetic", "microphone"]);
      ready.resolve();
      await start;
      expect(steps).toEqual(["synthetic", "microphone", "activate", "unmute"]);
      expect(preparationIds).toHaveLength(2);
      expect(preparationIds[1]).toBe(preparationIds[0]);
    } finally {
      stop();
      live.dispose();
    }
  });

  // spec: UI-1608
  test.each(["peer failure", "expiry"])("a claimed preparation falls back for a draft on %s", async (failure) => {
    jest.useFakeTimers();
    const { host, live, offered, peerState, steps } = fixture(false, false, true);
    host.window.set(SELECTED_THREAD, undefined);
    host.window.set(DRAFT_THREAD, { workspaceId: "ws" });
    try {
      const prewarm = live.prewarm(null);
      await offered;
      const start = live.start({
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
      expect(steps).toEqual(["synthetic", "microphone"]);
      if (failure === "expiry") jest.advanceTimersByTime(120_000);
      else peerState("failed");
      expect(await prewarm).toBe(false);
      await start;
      expect(steps).toEqual(["synthetic", "microphone", "close", "discard", "cold", "create"]);
      expect(live.getSnapshot().local).toMatchObject({ kind: "running", threadId: "created" });
    } finally {
      live.dispose();
      jest.useRealTimers();
    }
  });

  // spec: UI-1608
  test("switching threads cancels the claimed link before a late prepare answer", async () => {
    const { host, live, offered, answer, peerState, steps } = fixture(false, false, true);
    try {
      const prewarm = live.prewarm("t1");
      await offered;
      const start = live.start("t1");
      expect(steps).toEqual(["synthetic", "microphone"]);
      host.window.set(SELECTED_THREAD, "t2");
      expect(steps).toEqual(["synthetic", "microphone", "close", "discard"]);
      expect(await prewarm).toBe(false);
      await start;
      answer.resolve({ sdpAnswer: "prepare-answer" });
      peerState("connected");
      expect(live.getSnapshot().local.kind).toBe("idle");
      expect(steps).toEqual(["synthetic", "microphone", "close", "discard"]);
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
