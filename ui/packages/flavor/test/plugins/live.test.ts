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
  daemon = await FlavorDaemon.start(init(`{ endpoint: { baseUrl: ${JSON.stringify(realtime.baseUrl)} } }`));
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

// spec: DMN-100, DMN-101, DMN-105, DMN-946, DMN-947, DMN-118, DMN-1230, PRT-456, DMN-1225, DMN-1226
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

  // spec: DMN-102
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
  expect(resultOf(await userCall("live.voice", { voice: "maple" }))).toEqual({ voice: "maple" });
  expect(await userCall("live.voice", { voice: "alloy" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
  const connected = resultOf(await userCall("live.connect", { threadId, sdpOffer: "offer" })) as { voice: string };
  expect(connected.voice).toBe("maple");
  resultOf(await userCall("live.stop", { threadId }));
});

// spec: DMN-104
test("without a stand-in endpoint, a daemon without an openai-codex login says so", async () => {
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

/** Starts the daemon again with the `live` part's options `options` (inside `{ … }`, after the endpoint) and a thread. */
async function restartWith(options: string): Promise<void> {
  await daemon.stop();
  daemon = await FlavorDaemon.start(init(`{ endpoint: { baseUrl: ${JSON.stringify(realtime.baseUrl)} }, ${options} }`));
  threadId = await createThread(daemon.socket);
}

/** The text of a user message of the thread, as its `message_end` carries it; `undefined` for other frames. */
function userText(frame: ServerFrame): string | undefined {
  if (frame.type !== "event" || frame.topic !== `thread/${threadId}`) return undefined;
  const event = frame.event as { kind: string; event?: { type: string; message?: { role: string; content: unknown } } };
  const message = event.kind === "pi" && event.event?.type === "message_end" ? event.event.message : undefined;
  if (message?.role !== "user" || !Array.isArray(message.content)) return undefined;
  return message.content.map((part: { text?: string }) => part.text ?? "").join("");
}

/** The thread's first user message equal to `text`, received already or awaited. */
const userMessage = (text: string) =>
  daemon.socket.next(`the user message ${JSON.stringify(text)}`, (frame: ServerFrame) => userText(frame) === text);

/** The `response.create` the plugin sent whose instructions end with `text`. */
const said = (text: string) =>
  realtime.next(`the voice to say ${JSON.stringify(text)}`, (message) => {
    const response = message.response as { instructions?: string } | undefined;
    return message.type === "response.create" && response?.instructions?.endsWith(`\n\n${text}`) === true;
  });

const turnDetection = (message: { [key: string]: unknown }) =>
  (message.session as { audio: { input?: { turn_detection: unknown } } }).audio.input?.turn_detection;

// spec: DMN-1231, DMN-1232, DMN-1233
test("a direct call never answers on its own: the user's words reach the thread with the note, the answer is said word for word", async () => {
  await restartWith(`mode: "direct", directNote: "(spoken)"`);
  const connected = resultOf(await userCall("live.connect", { threadId, sdpOffer: "offer" })) as { context: string[] };
  expect(connected.context.join("")).toContain("direct conversation");
  expect(connected.context.join("")).not.toContain("<about>");
  expect(connected.context.at(-1)).toContain("speak only when a response asks you to say a text");
  const update = await realtime.next("the session update", (message) => message.type === "session.update");
  expect(turnDetection(update)).toEqual({ type: "server_vad", create_response: false });
  await signal(
    "the listening direct call",
    (live) => live.session?.phase === "listening" && live.session.mode === "direct",
  );

  // A delegation the voice makes anyway is not the user's message.
  realtime.send({
    type: "delegation.created",
    item: { type: "delegation", target: "client", id: "d9", content: [{ type: "input_text", text: "not this" }] },
  });
  realtime.send({ type: "input_transcript.added", item: { text: "show **the**" } });
  realtime.send({ type: "turn.done", turn: { role: "user", transcript: "show **the** `files`" } });
  await userMessage("show **the** `files`\n\n(spoken)");
  await signal("the working call", phase("working"));
  const answer = await said("echo: show the files\n\n(spoken)");
  expect(answer.response).toEqual({
    instructions: expect.stringMatching(/^Say exactly the following text aloud, word for word/),
  });
  // The answer goes out as the call listens again.
  expect(resultOf(await userCall("live.state", { threadId }))).toMatchObject({ session: { phase: "listening" } });
  expect(daemon.socket.frames.flatMap((frame) => userText(frame) ?? [])).toEqual(["show **the** `files`\n\n(spoken)"]);
  expect(realtime.sent.filter((message) => message.type === "response.create")).toHaveLength(1);
  expect(realtime.sent.some((message) => message.type === "delegation.context.append")).toBe(false);
  resultOf(await userCall("live.stop", { threadId }));
});

// spec: DMN-1232, DMN-1234
test("a direct call steers the working agent, cues its progress and says its final answer", async () => {
  await restartWith(`mode: "direct", directNote: "", progressMs: 60000`);
  resultOf(await userCall("live.connect", { threadId, sdpOffer: "offer" }));
  await signal("the listening call", phase("listening"));
  realtime.send({ type: "turn.done", turn: { role: "user", transcript: "work slowly on the parser" } });
  await userMessage("work slowly on the parser");
  // The agent's `bash`: one cue, the voice still saying it.
  await said("Running a command.");
  realtime.send({ type: "turn.created", turn: { role: "assistant", id: "t1" } });
  realtime.send({ type: "turn.done", turn: { role: "user", transcript: "and add tests" } });
  await userMessage("and add tests");
  await said("steered: and add tests");
  expect(resultOf(await userCall("live.state", { threadId }))).toMatchObject({ session: { phase: "listening" } });
  expect(realtime.sent.filter((message) => message.type === "response.create")).toHaveLength(2);
  resultOf(await userCall("live.stop", { threadId }));
});

// spec: DMN-1235, DMN-1231
test("`live.mode` switches a running call both ways and sets the next calls' mode", async () => {
  expect(resultOf(await userCall("live.mode", {}))).toEqual({ mode: "relay" });
  const relay = resultOf(await userCall("live.connect", { threadId, sdpOffer: "offer" })) as { context: string[] };
  expect(relay.context.join("")).toContain("<about>");
  const opened = await realtime.next("the session update", (message) => message.type === "session.update");
  expect(turnDetection(opened)).toBeUndefined();
  await signal("the listening call", phase("listening"));
  expect(resultOf(await userCall("live.mode", { threadId }))).toEqual({ mode: "relay" });

  expect(resultOf(await userCall("live.mode", { threadId, mode: "direct" }))).toEqual({ mode: "direct" });
  const toDirect = await realtime.next(
    "the switch to direct",
    (message) => message.type === "session.update" && message !== opened,
  );
  expect(turnDetection(toDirect)).toEqual({ type: "server_vad", create_response: false });
  await realtime.next(
    "the direct context",
    (message) => message.type === "session.context.append" && JSON.stringify(message).includes("direct conversation"),
  );
  await signal("the direct call", (live) => live.session?.mode === "direct");
  realtime.send({ type: "turn.done", turn: { role: "user", transcript: "hello there" } });
  const spoken = await daemon.socket.next("the spoken message", (frame: ServerFrame) =>
    (userText(frame) ?? "").startsWith("hello there\n\n(Voice conversation: everything you write will be read aloud."),
  );
  expect(userText(spoken)).toEndWith("say what you did, not how.)");
  await realtime.next("the answer said", (message) => message.type === "response.create");

  expect(resultOf(await userCall("live.mode", { threadId, mode: "relay" }))).toEqual({ mode: "relay" });
  const toRelay = await realtime.next(
    "the switch to relay",
    (message) => message.type === "session.update" && message !== opened && message !== toDirect,
  );
  expect(turnDetection(toRelay)).toEqual({ type: "server_vad", create_response: true });
  await signal("the relay call", (live) => live.session?.mode === "relay");
  resultOf(await userCall("live.stop", { threadId }));
  await within("the sideband to close", realtime.closed.promise);

  expect(await userCall("live.mode", { mode: "loud" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
  expect(resultOf(await userCall("live.mode", { mode: "direct" }))).toEqual({ mode: "direct" });
  const next = resultOf(await userCall("live.connect", { threadId, sdpOffer: "again" })) as { context: string[] };
  expect(next.context.join("")).toContain("direct conversation");
  resultOf(await userCall("live.stop", { threadId }));
});

// spec: DMN-1235
test("a switch while the call is connecting reaches the session once it opens", async () => {
  const stalled = Promise.withResolvers<void>();
  realtime.stall = stalled.promise;
  const pending = userCall("live.connect", { threadId, sdpOffer: "stalled" });
  await signal("the connecting call", phase("connecting"));
  expect(resultOf(await userCall("live.mode", { threadId, mode: "direct" }))).toEqual({ mode: "direct" });
  stalled.resolve();
  realtime.stall = undefined;
  const connected = resultOf(await pending) as { context: string[] };
  expect(connected.context.join("")).toContain("direct conversation");
  const updates = () => realtime.sent.filter((message) => message.type === "session.update");
  await realtime.next(
    "the switched update",
    (message) => message.type === "session.update" && message !== updates()[0],
  );
  expect(updates().map(turnDetection)).toEqual([undefined, { type: "server_vad", create_response: false }]);
  resultOf(await userCall("live.stop", { threadId }));
});
