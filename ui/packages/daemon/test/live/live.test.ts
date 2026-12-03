// Live voice (`features/live.ts`): a fake OpenAI Realtime endpoint on loopback stands in for Codex; the fake thread
// host answers the delegated requests (`echo: <text>`).

import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ServerFrame } from "@omfp/protocol";
import type { ServerWebSocket } from "bun";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon, within } from "../kernel/support.ts";

/** The fake realtime endpoint: the offers it got, the sideband and what the daemon sent on it. */
class FakeRealtime {
  readonly offers: string[] = [];
  readonly sent: { type: string; [key: string]: unknown }[] = [];
  sideband: ServerWebSocket<unknown> | undefined;
  closed = Promise.withResolvers<void>();
  #waiters = new Set<() => void>();
  status = 201;
  readonly server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request, server) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/realtime/calls" && request.method === "POST") {
        this.offers.push(await request.text());
        if (this.status !== 201) return new Response("no capacity", { status: this.status });
        return new Response("answer-sdp", { status: 201, headers: { location: "/v1/realtime/calls/call_1" } });
      }
      if (url.pathname === "/v1/realtime" && url.searchParams.get("call_id") === "call_1" && server.upgrade(request)) {
        return undefined;
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open: (socket) => {
        this.sideband = socket;
      },
      message: (_socket, message) => {
        this.sent.push(JSON.parse(String(message)));
        for (const wake of this.#waiters) wake();
      },
      close: () => this.closed.resolve(),
    },
  });

  get baseUrl(): string {
    return `http://127.0.0.1:${this.server.port}/v1`;
  }

  send(event: unknown): void {
    this.sideband?.send(JSON.stringify(event));
  }

  /** The first message the daemon sent matching `match`. */
  async next(what: string, match: (message: { type: string; [key: string]: unknown }) => boolean) {
    const found = async () => {
      for (;;) {
        const message = this.sent.find(match);
        if (message !== undefined) return message;
        const { promise, resolve } = Promise.withResolvers<void>();
        this.#waiters.add(resolve);
        await promise;
        this.#waiters.delete(resolve);
      }
    };
    return within(what, found(), () => JSON.stringify(this.sent));
  }
}

let realtime: FakeRealtime;
let daemon: TestDaemon;
let socket: RawSocket;
let threadId: string;
const savedEndpoint = process.env.OMFP_LIVE_ENDPOINT;

beforeEach(async () => {
  realtime = new FakeRealtime();
  process.env.OMFP_LIVE_ENDPOINT = realtime.baseUrl;
  daemon = await testDaemon();
  socket = await RawSocket.ready(daemon.daemon);
  const index = resultOf(await socket.request("subscribe", { topic: "index" })) as {
    state: { workspaces: { id: string }[] };
  };
  const created = resultOf(
    await socket.request("threads.create", { workspace: { id: index.state.workspaces[0]?.id } }),
  ) as { id: string };
  threadId = created.id;
  resultOf(await socket.request("subscribe", { topic: `thread/${threadId}` }));
});

afterEach(async () => {
  socket.close();
  await daemon.stop();
  removeDir(daemon);
  realtime.server.stop(true);
  if (savedEndpoint === undefined) delete process.env.OMFP_LIVE_ENDPOINT;
  else process.env.OMFP_LIVE_ENDPOINT = savedEndpoint;
});

/** The live events of the thread's topic so far. */
function liveEvents(): { kind: string; [key: string]: unknown }[] {
  return socket.frames.flatMap((frame) =>
    frame.type === "event" && frame.topic === `thread/${threadId}`
      ? [frame.event as { kind: string; [key: string]: unknown }].filter((event) => event.kind.startsWith("live_"))
      : [],
  );
}

const liveEvent = (kind: string, match: (event: Record<string, unknown>) => boolean = () => true) =>
  socket.next(`the ${kind} event`, (frame: ServerFrame) => {
    if (frame.type !== "event" || frame.topic !== `thread/${threadId}`) return false;
    const event = frame.event as { kind: string };
    return event.kind === kind && match(event);
  });

// spec: DMN-100, DMN-101, DMN-105, DMN-946, DMN-947, DMN-118, PRT-050
test("a window's offer is relayed, the voice's request reaches the thread and the agent's answer the voice", async () => {
  const connected = resultOf(await socket.request("thread.live_connect", { threadId, sdpOffer: "offer-sdp" })) as {
    sdpAnswer: string;
    voice: string;
    context: string[];
  };
  expect(connected.sdpAnswer).toBe("answer-sdp");
  expect(connected.voice).toBe("sol");
  expect(realtime.offers).toEqual(["offer-sdp"]);
  expect(connected.context[0]).toStartWith("Silent setup of this voice session");
  expect(connected.context.join("")).toContain("<about>");
  for (const chunk of connected.context) expect(new TextEncoder().encode(chunk).length).toBeLessThanOrEqual(500);
  const update = await realtime.next("the session update", (message) => message.type === "session.update");
  expect(JSON.stringify(update)).toContain("omfp's voice");
  await liveEvent("live_phase", (event) => event.phase === "listening");

  realtime.send({ type: "input_transcript.added", item: { text: "list" } });
  realtime.send({ type: "input_transcript.added", item: { text: "list the files" } });
  realtime.send({ type: "turn.done", turn: { role: "user", transcript: "list the files" } });
  realtime.send({
    type: "delegation.created",
    item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "list the files" }] },
  });
  const final = await realtime.next(
    "the agent's answer",
    (message) =>
      message.type === "delegation.context.append" && JSON.stringify(message).includes("echo: list the files"),
  );
  expect(final).toEqual({
    type: "delegation.context.append",
    delegation_item_id: "d1",
    content: [{ type: "input_text", text: '"Agent Final Message":\n\necho: list the files' }],
  });
  await liveEvent("live_phase", (event) => event.phase === "working");
  expect(liveEvents().filter((event) => event.kind === "live_transcript")).toEqual([
    { kind: "live_transcript", role: "user", turn: 1, text: "list", final: false },
    { kind: "live_transcript", role: "user", turn: 1, text: "list the files", final: false },
    { kind: "live_transcript", role: "user", turn: 1, text: "list the files", final: true },
  ]);
  expect(liveEvents()[0]).toMatchObject({ kind: "live_session", owner: { client: "raw" } });

  // spec: DMN-102, PRT-050
  expect(resultOf(await socket.request("thread.live_mute", { threadId, muted: true }))).toEqual({ muted: true });
  await liveEvent("live_phase", (event) => event.phase === "muted");
  expect(await socket.request("thread.live_connect", { threadId, sdpOffer: "again" })).toMatchObject({
    ok: false,
    error: { code: "conflict" },
  });
  resultOf(await socket.request("thread.live_stop", { threadId }));
  await realtime.next("the close", (message) => message.type === "session.close");
  await within("the sideband to close", realtime.closed.promise);
  expect(liveEvents().at(-1)).toEqual({ kind: "live_end" });
  expect(await socket.request("thread.live_mute", { threadId, muted: false })).toMatchObject({
    ok: false,
    error: { code: "conflict" },
  });
});

// spec: DMN-947
test("a delegation the agent ends without text still gets an answer, and the voice listens again", async () => {
  resultOf(await socket.request("thread.live_connect", { threadId, sdpOffer: "offer" }));
  await liveEvent("live_phase", (event) => event.phase === "listening");
  realtime.send({
    type: "delegation.created",
    item: { type: "delegation", target: "client", id: "d2", content: [{ type: "input_text", text: "fail silently" }] },
  });
  const final = await realtime.next(
    "the failure answer",
    (message) => message.type === "delegation.context.append" && message.delegation_item_id === "d2",
  );
  expect(final).toEqual({
    type: "delegation.context.append",
    delegation_item_id: "d2",
    content: [
      { type: "input_text", text: '"Agent Final Message":\n\nThe agent failed before it answered: provider exploded' },
    ],
  });
  const isPhase = (frame: ServerFrame, phase: string) =>
    frame.type === "event" &&
    frame.topic === `thread/${threadId}` &&
    (frame.event as { kind: string; phase?: string }).kind === "live_phase" &&
    (frame.event as { phase?: string }).phase === phase;
  const working = socket.frames.findIndex((frame) => isPhase(frame, "working"));
  expect(working).toBeGreaterThanOrEqual(0);
  await socket.next(
    "listening again",
    (frame) => isPhase(frame, "listening") && socket.frames.indexOf(frame) > working,
  );
});

// spec: DMN-101
test("two windows connecting at once: one gets the call, the other a conflict", async () => {
  const other = await RawSocket.ready(daemon.daemon);
  // A thread nobody subscribed to: its transcript is not read yet, so both connects wait for it.
  const index = resultOf(await socket.request("threads.list", {})) as { threads: { workspaceId: string }[] };
  const { id: fresh } = resultOf(
    await socket.request("threads.create", { workspace: { id: index.threads[0]?.workspaceId } }),
  ) as { id: string };
  const answers = await Promise.all([
    socket.request("thread.live_connect", { threadId: fresh, sdpOffer: "first" }),
    other.request("thread.live_connect", { threadId: fresh, sdpOffer: "second" }),
  ]);
  expect(answers.map((answer) => answer.ok).sort()).toEqual([false, true]);
  expect(answers.find((answer) => !answer.ok)).toMatchObject({ error: { code: "conflict" } });
  expect(realtime.offers).toHaveLength(1);
  // The one call is the one `thread.live_stop` ends.
  resultOf(await socket.request("thread.live_stop", { threadId: fresh }));
  await within("the sideband to close", realtime.closed.promise);
  other.close();
});

// spec: DMN-103
test("stopping or deleting the thread ends its call, though its agent host never ran", async () => {
  resultOf(await socket.request("thread.live_connect", { threadId, sdpOffer: "offer" }));
  resultOf(await socket.request("thread.stop", { threadId }));
  await within("the sideband to close", realtime.closed.promise);
  await liveEvent("live_end");

  realtime.closed = Promise.withResolvers<void>();
  resultOf(await socket.request("thread.live_connect", { threadId, sdpOffer: "again" }));
  resultOf(await socket.request("threads.delete", { threadId }));
  await within("the second sideband to close", realtime.closed.promise);
});

// spec: DMN-103
test("closing the window that opened the call ends it", async () => {
  const other = await RawSocket.ready(daemon.daemon);
  resultOf(await other.request("thread.live_connect", { threadId, sdpOffer: "offer" }));
  other.close();
  await within("the sideband to close", realtime.closed.promise);
  await liveEvent("live_end");
});

// spec: DMN-104, DMN-948, PRT-053
test("failures are readable: a refused signaling, no openai-codex login, no daemon-side audio", async () => {
  realtime.status = 503;
  const refused = await socket.request("thread.live_connect", { threadId, sdpOffer: "offer" });
  expect(refused).toMatchObject({ ok: false, error: { code: "omp_error" } });
  expect(JSON.stringify(refused)).toContain("live voice failed: Live endpoint signaling failed (503): no capacity");
  await liveEvent("live_end", (event) => typeof event.error === "string");

  delete process.env.OMFP_LIVE_ENDPOINT;
  const noLogin = await socket.request("thread.live_connect", { threadId, sdpOffer: "offer" });
  expect(noLogin).toMatchObject({
    ok: false,
    error: {
      code: "omp_error",
      message: "live voice needs an `openai-codex` login: log in to OpenAI (ChatGPT Plus/Pro), then try again",
    },
  });
  expect(await socket.request("thread.live_start", { threadId })).toMatchObject({
    ok: false,
    error: { code: "bad_request" },
  });
});
