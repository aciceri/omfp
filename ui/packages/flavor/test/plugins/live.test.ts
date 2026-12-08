// The flavor's live voice (`live/`) in the user host: windows reach it with `user.call` and hear the `live` signal; a
// fake OpenAI Realtime endpoint on loopback (the part's `endpoint` option) stands in for Codex, and the fake thread host
// answers the delegated requests (`echo: <text>`).

import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ServerFrame } from "@omfp/protocol";
import type { ServerWebSocket } from "bun";
import { RawSocket, resultOf, within } from "../../../daemon/test/kernel/support.ts";
import type { LiveThread } from "../../src/live/types.ts";
import { FlavorDaemon } from "./daemon.ts";

/** The fake realtime endpoint: the offers it got, the sideband and what the plugin sent on it. */
class FakeRealtime {
  readonly offers: string[] = [];
  offered = Promise.withResolvers<void>();
  readonly sent: { type: string; [key: string]: unknown }[] = [];
  sideband: ServerWebSocket<unknown> | undefined;
  closed = Promise.withResolvers<void>();
  #waiters = new Set<() => void>();
  status = 201;
  /** While set, signaling waits for it before answering: a stalled endpoint. */
  stall: Promise<void> | undefined;
  readonly server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request, server) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/realtime/calls" && request.method === "POST") {
        this.offers.push(await request.text());
        this.offered.resolve();
        await this.stall;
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

  /** The first message the plugin sent matching `match`. */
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

const init = (options: string) => `import { livePlugin } from "@omfp/flavor";
export default (ctx) => { ctx.plugin(livePlugin, ${options}); };`;

let realtime: FakeRealtime;
let daemon: FlavorDaemon;
let threadId: string;

async function createThread(socket: RawSocket): Promise<string> {
  const { id } = resultOf(await socket.request("threads.create", { workspace: { id: daemon.workspaceId } })) as {
    id: string;
  };
  resultOf(await socket.request("subscribe", { topic: `thread/${id}` }));
  return id;
}

beforeEach(async () => {
  realtime = new FakeRealtime();
  daemon = await FlavorDaemon.start(
    init(`{ prewarm: true, endpoint: { baseUrl: ${JSON.stringify(realtime.baseUrl)} } }`),
  );
  threadId = await createThread(daemon.socket);
});

afterEach(async () => {
  await daemon.stop();
  realtime.server.stop(true);
});

const userCall = (method: string, params: unknown, socket = daemon.socket) =>
  socket.request("user.call", { method, params });

/** The `live` signal `frame` carries on `thread`'s topic, if it is one. */
function liveOf(frame: ServerFrame): LiveThread | undefined {
  if (frame.type !== "transient" || frame.topic !== `thread/${threadId}`) return undefined;
  const { event } = frame;
  // The plugin's payload: what `live.state` answers.
  const live = event.kind === "signal" && event.name === "live" ? (event.data as LiveThread) : undefined;
  return live;
}

/** The `live` signals of the thread's topic so far. */
function signals(): LiveThread[] {
  return daemon.socket.frames.flatMap((frame) => liveOf(frame) ?? []);
}

/** The first `live` signal of the thread matching `match`, received already or awaited. */
const signal = (what: string, match: (live: LiveThread) => boolean) =>
  daemon.socket.next(what, (frame: ServerFrame) => {
    const live = liveOf(frame);
    return live !== undefined && match(live);
  });

const phase = (value: string) => (live: LiveThread) => live.session?.phase === value;
const ended = (live: LiveThread) => live.session === null;

// spec: DMN-100, DMN-101, DMN-102, DMN-105, DMN-946, DMN-947, DMN-118, DMN-1230, PRT-456, DMN-1225, DMN-1226
test("a window's offer is relayed, the voice's request reaches the thread and the agent's answer the voice", async () => {
  const connected = resultOf(await userCall("live.connect", { threadId, sdpOffer: "offer-sdp" })) as {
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
  await signal("the listening call", phase("listening"));
  expect(signals()[0]?.session?.owner.client).toBe("raw");
  expect(resultOf(await userCall("live.state", { threadId }))).toMatchObject({ session: { phase: "listening" } });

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
  await signal("the working call", phase("working"));
  await signal("the user's final line", (live) =>
    (live.session?.transcript ?? []).some(
      (line) => line.role === "user" && line.text === "list the files" && line.final,
    ),
  );

  expect(resultOf(await userCall("live.mute", { threadId, muted: true }))).toEqual({ muted: true });
  await signal("the muted call", phase("muted"));
  expect(await userCall("live.connect", { threadId, sdpOffer: "again" })).toMatchObject({
    ok: false,
    error: { code: "conflict" },
  });
  resultOf(await userCall("live.stop", { threadId }));
  await realtime.next("the close", (message) => message.type === "session.close");
  await within("the sideband to close", realtime.closed.promise);
  expect(signals().at(-1)).toEqual({ session: null, error: null });
  expect(await userCall("live.mute", { threadId, muted: false })).toMatchObject({
    ok: false,
    error: { code: "conflict" },
  });
});

// spec: DMN-1602
test("preparing a peer is private and inactive; activation uses fresh context and reuses the sideband", async () => {
  expect(resultOf(await userCall("live.prewarm.available", {}))).toEqual({ enabled: true });
  const { socket } = daemon;
  const params = { threadId, preparationId: "private-preparation-id" };
  expect(resultOf(await userCall("live.prepare", { ...params, sdpOffer: "warm-offer" }))).toEqual({
    sdpAnswer: "answer-sdp",
  });
  const neutral = await realtime.next("neutral instructions", (message) => message.type === "session.update");
  const payload = JSON.stringify(neutral);
  expect(payload).toContain('"voice":"sol"');
  for (const secret of [threadId, daemon.workspaceId, params.preparationId, "<about>", "OS account:"]) {
    expect(payload).not.toContain(secret);
  }
  expect(resultOf(await userCall("live.state", { threadId }))).toEqual({ session: null, error: null });
  expect(signals()).toEqual([]);
  realtime.send({
    type: "delegation.created",
    item: {
      type: "delegation",
      target: "client",
      id: "early",
      content: [{ type: "input_text", text: "early request" }],
    },
  });

  resultOf(await socket.request("thread.prompt", { threadId, text: "new context after preparing" }));
  await socket.next("agent settles after the new prompt", (frame) => {
    return (
      frame.type === "event" &&
      frame.topic === `thread/${threadId}` &&
      frame.event.kind === "pi" &&
      frame.event.event.type === "agent_settled"
    );
  });
  const activated = resultOf(await userCall("live.activate", params)) as { context: string[] };
  expect(activated.context.join("")).toContain("Agent model:");
  expect(activated.context.join("")).not.toContain("new context after preparing");
  const update = await realtime.next(
    "the activated instructions",
    (message) => message.type === "session.update" && message !== neutral,
  );
  expect(JSON.stringify(update)).toContain("new context after preparing");
  expect(JSON.stringify(update)).not.toContain("early request");
  expect(realtime.offers).toEqual(["warm-offer"]);
  await signal("the activated call", phase("listening"));

  realtime.send({
    type: "delegation.created",
    item: {
      type: "delegation",
      target: "client",
      id: "active",
      content: [{ type: "input_text", text: "active request" }],
    },
  });
  const answer = await realtime.next(
    "the active delegation's answer",
    (message) => message.type === "delegation.context.append",
  );
  expect(answer.delegation_item_id).toBe("active");
  expect(JSON.stringify(answer)).toContain("echo: active request");
});

// spec: DMN-1602
test("the daemon admits one preparation; only the owning window and exact ID and thread can use it", async () => {
  const other = await RawSocket.ready(daemon.test.daemon);
  const params = { threadId, preparationId: "current" };
  try {
    resultOf(await userCall("live.prepare", { ...params, sdpOffer: "offer" }, other));
    const otherThread = await createThread(daemon.socket);
    expect(await userCall("live.prepare", { ...params, threadId: otherThread, sdpOffer: "second" })).toMatchObject({
      ok: false,
      error: { code: "conflict" },
    });
    expect(await userCall("live.prepare", { ...params, sdpOffer: "renewal" }, other)).toMatchObject({
      ok: false,
      error: { code: "conflict" },
    });
    for (const [request, socket] of [
      [params, daemon.socket],
      [{ ...params, preparationId: "old" }, other],
      [{ ...params, threadId: otherThread }, other],
    ] as const) {
      expect(await userCall("live.activate", request, socket)).toMatchObject({
        ok: false,
        error: { code: "conflict" },
      });
      expect(resultOf(await userCall("live.discard", request, socket))).toEqual({});
    }
    const answers = await Promise.all([
      userCall("live.activate", params, other),
      userCall("live.activate", params, other),
    ]);
    expect(answers.map((answer) => answer.ok).sort()).toEqual([false, true]);
    expect(realtime.offers).toEqual(["offer"]);
  } finally {
    other.close();
  }
  await within("the activated call closes with its owner", realtime.closed.promise);
});

// spec: DMN-1602
test("a draft preparation has no thread until its owner activates it once on a newly created thread", async () => {
  const other = await RawSocket.ready(daemon.test.daemon);
  const draft = { threadId: null, preparationId: "draft" };
  try {
    expect(
      await userCall("live.prepare", { preparationId: draft.preparationId, sdpOffer: "missing thread" }),
    ).toMatchObject({
      ok: false,
      error: { code: "bad_request" },
    });
    expect(resultOf(await userCall("live.prepare", { ...draft, sdpOffer: "draft offer" }))).toEqual({
      sdpAnswer: "answer-sdp",
    });
    expect(resultOf(await userCall("live.state", { threadId }))).toEqual({ session: null, error: null });
    expect(signals()).toEqual([]);
    expect(await userCall("live.activate", draft)).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(await userCall("live.prepare", { threadId, preparationId: "existing", sdpOffer: "second" })).toMatchObject({
      ok: false,
      error: { code: "conflict" },
    });
    expect(resultOf(await userCall("live.discard", draft, other))).toEqual({});
    expect(resultOf(await userCall("live.discard", { ...draft, threadId }))).toEqual({});
    resultOf(await userCall("live.stop", { threadId }));
    const unrelated = threadId;
    threadId = await createThread(daemon.socket);
    const activation = { ...draft, threadId };
    expect(await userCall("live.activate", activation, other)).toMatchObject({
      ok: false,
      error: { code: "conflict" },
    });
    const first = userCall("live.activate", activation);
    const rebind = userCall("live.activate", { ...activation, threadId: unrelated });
    expect(resultOf(await first)).toMatchObject({ context: expect.any(Array) });
    expect(await rebind).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await userCall("live.activate", activation)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(realtime.offers).toEqual(["draft offer"]);
    await signal("the activated draft call", phase("listening"));
    expect(resultOf(await userCall("live.state", { threadId: unrelated }))).toEqual({ session: null, error: null });
  } finally {
    other.close();
  }
});

// spec: DMN-1602
test("discard and a failed activation both close a draft preparation", async () => {
  const draft = { threadId: null, preparationId: "draft" };
  resultOf(await userCall("live.prepare", { ...draft, sdpOffer: "discard me" }));
  expect(resultOf(await userCall("live.discard", draft))).toEqual({});
  await within("the discarded draft closes", realtime.closed.promise);

  realtime.closed = Promise.withResolvers<void>();
  resultOf(await userCall("live.prepare", { ...draft, sdpOffer: "try to activate" }));
  expect(await userCall("live.activate", { ...draft, threadId: "not-a-thread" })).toMatchObject({ ok: false });
  await within("the failed draft closes", realtime.closed.promise);
  expect(await userCall("live.activate", { ...draft, threadId })).toMatchObject({
    ok: false,
    error: { code: "conflict" },
  });
});

// spec: DMN-1602
test("discard cancels a pending preparation without signals and a same-thread cold call can replace a ready one", async () => {
  const params = { threadId, preparationId: "pending" };
  const stalled = Promise.withResolvers<void>();
  realtime.stall = stalled.promise;
  const pending = userCall("live.prepare", { ...params, sdpOffer: "stalled" });
  const ready = { ...params, preparationId: "ready" };
  try {
    await within(
      "the prepared offer",
      Promise.race([
        realtime.offered.promise,
        pending.then((result) => {
          throw new Error(`preparation finished before signaling: ${JSON.stringify(result)}`);
        }),
      ]),
    );
    expect(resultOf(await userCall("live.discard", params))).toEqual({});
    realtime.stall = undefined;
    resultOf(await userCall("live.prepare", { ...ready, sdpOffer: "ready" }));
    expect(await pending).toMatchObject({ ok: false });
    expect(realtime.sideband?.readyState).toBe(WebSocket.OPEN);
  } finally {
    stalled.resolve();
  }
  expect(signals()).toEqual([]);
  resultOf(await userCall("live.connect", { threadId, sdpOffer: "cold" }));
  await realtime.next("the discarded preparation's close", (message) => message.type === "session.close");
  expect(await userCall("live.activate", ready)).toMatchObject({ ok: false });
  expect(resultOf(await userCall("live.state", { threadId }))).toMatchObject({ session: { phase: "listening" } });
});

// spec: DMN-1602
test("an idle preparation closes with its window or when its original two-minute timer fires", async () => {
  await daemon.stop();
  const options = `{ prewarm: true, endpoint: { baseUrl: ${JSON.stringify(realtime.baseUrl)} } }`;
  // Drive the preparation's timer in the test user host without sleeping or changing the production deadline.
  daemon = await FlavorDaemon.start(`import { livePlugin } from "@omfp/flavor";
export default (ctx) => {
  const startTimer = globalThis.setTimeout;
  let expire, count = 0;
  globalThis.setTimeout = (fn, delay, ...args) => {
    if (delay === 120_000) {
      expire = () => fn(...args);
      count++;
    }
    return startTimer(fn, delay, ...args);
  };
  ctx.effect(() => () => { globalThis.setTimeout = startTimer; });
  ctx.methods.define("test.expire", () => { expire(); return { count }; });
  ctx.plugin(livePlugin, ${options});
};`);
  threadId = await createThread(daemon.socket);
  const owner = await RawSocket.ready(daemon.test.daemon);
  const params = { threadId: null, preparationId: "expires" };
  try {
    resultOf(await userCall("live.prepare", { ...params, sdpOffer: "first" }, owner));
  } finally {
    owner.close();
  }
  await within("the idle sideband closes with its window", realtime.closed.promise);
  realtime.closed = Promise.withResolvers<void>();
  resultOf(await userCall("live.prepare", { ...params, sdpOffer: "second" }));
  expect(await userCall("live.prepare", { ...params, sdpOffer: "renew" })).toMatchObject({
    ok: false,
    error: { code: "conflict" },
  });
  expect(resultOf(await userCall("test.expire", {}))).toEqual({ count: 2 });
  await within("the second idle sideband closes at expiry", realtime.closed.promise);
  expect(await userCall("live.activate", { ...params, threadId })).toMatchObject({
    ok: false,
    error: { code: "conflict" },
  });
  realtime.closed = Promise.withResolvers<void>();
  resultOf(await userCall("live.prepare", { ...params, threadId, sdpOffer: "third" }));
  resultOf(await userCall("live.stop", { threadId }));
  await within("the third idle sideband closes on stop", realtime.closed.promise);
  expect(signals()).toEqual([]);
});

// spec: DMN-947
test("a delegation the agent ends without text still gets an answer, and the voice listens again", async () => {
  resultOf(await userCall("live.connect", { threadId, sdpOffer: "offer" }));
  await signal("the listening call", phase("listening"));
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
  const { socket } = daemon;
  const working = socket.frames.indexOf(await signal("the working call", phase("working")));
  await socket.next(
    "listening again",
    (frame) => socket.frames.indexOf(frame) > working && liveOf(frame)?.session?.phase === "listening",
  );
});

// spec: DMN-101
test("two windows connecting at once: one gets the call, the other a conflict", async () => {
  const other = await RawSocket.ready(daemon.test.daemon);
  const answers = await Promise.all([
    userCall("live.connect", { threadId, sdpOffer: "first" }),
    userCall("live.connect", { threadId, sdpOffer: "second" }, other),
  ]);
  expect(answers.map((answer) => answer.ok).sort()).toEqual([false, true]);
  expect(answers.find((answer) => !answer.ok)).toMatchObject({ error: { code: "conflict" } });
  expect(realtime.offers).toHaveLength(1);
  resultOf(await userCall("live.stop", { threadId }));
  await within("the sideband to close", realtime.closed.promise);
  other.close();
});

// spec: DMN-103, DMN-1227
test("stopping or deleting the thread ends its call", async () => {
  resultOf(await userCall("live.connect", { threadId, sdpOffer: "offer" }));
  resultOf(await daemon.socket.request("thread.stop", { threadId }));
  await within("the sideband to close", realtime.closed.promise);
  await signal("the end of the call", ended);

  realtime.closed = Promise.withResolvers<void>();
  resultOf(await userCall("live.connect", { threadId, sdpOffer: "again" }));
  resultOf(await daemon.socket.request("threads.delete", { threadId }));
  await within("the second sideband to close", realtime.closed.promise);
});

// spec: DMN-103, DMN-1227
test("closing the window that opened the call ends it", async () => {
  const other = await RawSocket.ready(daemon.test.daemon);
  resultOf(await userCall("live.connect", { threadId, sdpOffer: "offer" }, other));
  other.close();
  await within("the sideband to close", realtime.closed.promise);
  await signal("the end of the call", ended);
});

// spec: DMN-104, DMN-1230
test("a refused signaling ends the call with a readable error", async () => {
  realtime.status = 503;
  const refused = await userCall("live.connect", { threadId, sdpOffer: "offer" });
  expect(refused).toMatchObject({ ok: false, error: { code: "omp_error" } });
  expect(JSON.stringify(refused)).toContain("live voice failed: Live endpoint signaling failed (503): no capacity");
  await signal("the failed call", (live) => live.session === null && typeof live.error === "string");
  expect(resultOf(await userCall("live.state", { threadId }))).toMatchObject({ session: null });
});

// spec: DMN-101
test("stopping a call still opening cancels it and frees the thread at once", async () => {
  const stalled = Promise.withResolvers<void>();
  realtime.stall = stalled.promise;
  const pending = userCall("live.connect", { threadId, sdpOffer: "stalled" });
  await signal("the connecting call", phase("connecting"));
  resultOf(await userCall("live.stop", { threadId }));
  expect(resultOf(await userCall("live.state", { threadId }))).toEqual({ session: null, error: null });
  // The stalled signaling never answered, yet the thread takes the next call.
  realtime.stall = undefined;
  const retry = resultOf(await userCall("live.connect", { threadId, sdpOffer: "again" })) as { sdpAnswer: string };
  expect(retry.sdpAnswer).toBe("answer-sdp");
  expect(await pending).toMatchObject({
    ok: false,
    error: { code: "omp_error", message: "live voice failed: the live session stopped while connecting" },
  });
  await signal("the listening call", phase("listening"));
  stalled.resolve();
  resultOf(await userCall("live.stop", { threadId }));
});

// spec: DMN-101, DMN-104
test("a signaling that never answers gives up after the part's signaling timeout", async () => {
  await daemon.stop();
  const options = `{ endpoint: { baseUrl: ${JSON.stringify(realtime.baseUrl)} }, timeouts: { signalingMs: 100 } }`;
  daemon = await FlavorDaemon.start(init(options));
  threadId = await createThread(daemon.socket);
  const stalled = Promise.withResolvers<void>();
  realtime.stall = stalled.promise;
  expect(await userCall("live.connect", { threadId, sdpOffer: "offer" })).toMatchObject({
    ok: false,
    error: { code: "omp_error", message: "live voice failed: live signaling timed out after 100 ms" },
  });
  stalled.resolve();
  realtime.stall = undefined;
  resultOf(await userCall("live.connect", { threadId, sdpOffer: "again" }));
  resultOf(await userCall("live.stop", { threadId }));
});

// spec: UI-999
test("`live.voice` answers the voice of the next calls and sets it; an unknown voice is refused", async () => {
  expect(resultOf(await userCall("live.voice", {}))).toEqual({ voice: "sol" });
  const preparation = { threadId, preparationId: "old-voice" };
  resultOf(await userCall("live.prepare", { ...preparation, sdpOffer: "warm" }));
  expect(resultOf(await userCall("live.voice", { voice: "maple" }))).toEqual({ voice: "maple" });
  await within("the old voice's sideband to close", realtime.closed.promise);
  expect(await userCall("live.activate", preparation)).toMatchObject({ ok: false, error: { code: "conflict" } });
  expect(await userCall("live.voice", { voice: "alloy" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
  const connected = resultOf(await userCall("live.connect", { threadId, sdpOffer: "offer" })) as { voice: string };
  expect(connected.voice).toBe("maple");
  resultOf(await userCall("live.stop", { threadId }));
});

// spec: DMN-1602
test.each([
  { flags: "", enabled: false },
  { flags: "prewarm: false, prewarmPilot: true,", enabled: false },
  { flags: "prewarmPilot: false,", enabled: false },
  { flags: "prewarm: true, prewarmPilot: false,", enabled: true },
])("preparation follows $flags without signaling when disabled", async ({ flags, enabled }) => {
  await daemon.stop();
  daemon = await FlavorDaemon.start(init(`{ ${flags} endpoint: { baseUrl: ${JSON.stringify(realtime.baseUrl)} } }`));
  expect(resultOf(await userCall("live.prewarm.available", {}))).toEqual({ enabled });
  const prepare = await userCall("live.prepare", { threadId: null, sdpOffer: "offer", preparationId: "configured" });
  if (enabled) {
    expect(resultOf(prepare)).toEqual({ sdpAnswer: "answer-sdp" });
    expect(realtime.offers).toEqual(["offer"]);
  } else {
    expect(prepare).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(realtime.offers).toEqual([]);
  }
});

// spec: DMN-104
test("a default daemon still reports a missing Codex login", async () => {
  await daemon.stop();
  daemon = await FlavorDaemon.start(init("{}"));
  threadId = await createThread(daemon.socket);
  expect(await userCall("live.connect", { threadId, sdpOffer: "offer" })).toMatchObject({
    ok: false,
    error: {
      code: "omp_error",
      message: "live voice needs an `openai-codex` login: log in to OpenAI (ChatGPT Plus/Pro), then try again",
    },
  });
});
