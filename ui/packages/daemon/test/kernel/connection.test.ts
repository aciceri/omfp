// The outbound limit of one connection (PRT-023, PRT-630) against a socket that drains only when the test says so: a
// large snapshot keeps its subscription even though the socket buffers more than the limit after it, and what is left
// of it in the socket does not count as the client falling behind on the connection's other topics.

import { expect, test } from "bun:test";
import { PROTOCOL_VERSION } from "@omfp/protocol";
import type { ServerWebSocket } from "bun";
import { Connection, type ConnectionContext, type SocketData } from "../../src/kernel/connection.ts";
import { EventLog } from "../../src/kernel/event-log.ts";

const LIMIT = 1024;

// spec: PRT-023
test("a snapshot larger than the outbound limit to an empty buffer, with nothing to replay, stays subscribed", async () => {
  const sent: string[] = [];
  let buffered = 0;
  const answered = Promise.withResolvers<void>();
  const socket = {
    send(frame: string) {
      sent.push(frame);
      buffered += Buffer.byteLength(frame);
      if (frame.includes('"id":"s"')) answered.resolve();
    },
    getBufferedAmount: () => buffered,
    close() {},
  } as unknown as ServerWebSocket<SocketData>;
  const log = new EventLog<string, string>("big", "e1", "x".repeat(LIMIT * 4), (_state, event) => event, 16);
  const context = {
    methods: { names: () => [] },
    topics: { open: async () => log },
    windows: { attach() {}, detach() {} },
    tokenMatches: () => true,
    hello: {},
    nextNumber: () => 1,
    releasePermit() {},
    outboundLimitBytes: LIMIT,
    watch: () => undefined,
  } as unknown as ConnectionContext;
  const connection = new Connection(socket, context);
  connection.receive(
    JSON.stringify({
      type: "request",
      id: "h",
      method: "system.hello",
      params: { token: "t", protocol: PROTOCOL_VERSION, client: "test" },
    }),
  );
  buffered = 0;
  connection.receive(JSON.stringify({ type: "request", id: "s", method: "subscribe", params: { topic: "big" } }));
  await answered.promise;
  expect(buffered).toBeGreaterThan(LIMIT);
  expect(sent.some((frame) => frame.includes("resync_required"))).toBe(false);
  // Still subscribed: once the client caught up, the next event goes out.
  buffered = 0;
  log.push("y");
  expect(sent.at(-1)).toContain('"type":"event"');
  connection.closed();
});

/** A socket that buffers whatever it is handed until `drain(bytes)`, and a connection past its hello on it. */
function draining(topics: Record<string, EventLog<string, string>>) {
  const sent: string[] = [];
  let buffered = 0;
  const waiters: (() => void)[] = [];
  const socket = {
    send(frame: string) {
      sent.push(frame);
      buffered += Buffer.byteLength(frame);
      for (const wake of waiters.splice(0)) wake();
    },
    getBufferedAmount: () => buffered,
    close() {},
  } as unknown as ServerWebSocket<SocketData>;
  const context = {
    methods: { names: () => [], call: async () => ({ answered: true }) },
    topics: { open: async (topic: string) => topics[topic] },
    windows: { attach() {}, detach() {}, touch() {} },
    tokenMatches: () => true,
    hello: {},
    nextNumber: () => 1,
    releasePermit() {},
    outboundLimitBytes: LIMIT,
    watch: () => undefined,
  } as unknown as ConnectionContext;
  const connection = new Connection(socket, context);
  const request = (id: string, method: string, params: unknown) =>
    connection.receive(JSON.stringify({ type: "request", id, method, params }));
  /** The first frame sent from now on that contains `text`. */
  const next = async (text: string): Promise<string> => {
    const from = sent.length;
    for (;;) {
      const found = sent.slice(from).find((frame) => frame.includes(text));
      if (found !== undefined) return found;
      await new Promise<void>((wake) => waiters.push(wake));
    }
  };
  /** The answer to a request, sent already or awaited. */
  const answer = async (id: string): Promise<string> => {
    const found = sent.find((frame) => frame.includes(`"id":"${id}"`));
    return found ?? next(`"id":"${id}"`);
  };
  request("h", "system.hello", { token: "t", protocol: PROTOCOL_VERSION, client: "test" });
  return {
    sent,
    connection,
    request,
    answer,
    drain(bytes: number) {
      buffered = Math.max(0, buffered - bytes);
    },
    get buffered() {
      return buffered;
    },
  };
}

// spec: PRT-630
test("a thread's snapshot far beyond the outbound limit does not hold back the connection's other topics", async () => {
  const images = "i".repeat(LIMIT * 32);
  const thread = new EventLog<string, string>("thread/big", "e1", images, (_state, event) => event, 16);
  const index = new EventLog<string, string>("index", "e1", "threads", (_state, event) => event, 16);
  const socket = draining({ "thread/big": thread, index });
  socket.drain(socket.buffered);
  socket.request("i", "subscribe", { topic: "index" });
  await socket.answer("i");
  socket.request("t", "subscribe", { topic: "thread/big" });
  expect(await socket.answer("t")).toContain(images);
  expect(socket.buffered).toBeGreaterThan(LIMIT * 32);

  // The window is still reading the snapshot: the other topics' events, the thread's own and responses go out.
  index.push("a new thread");
  thread.push("settled");
  expect(socket.sent.at(-2)).toContain('"event":"a new thread"');
  expect(socket.sent.at(-1)).toContain('"event":"settled"');
  socket.request("c", "workspaces.list", {});
  expect(await socket.answer("c")).toContain('"answered":true');
  socket.request("w", "subscribe", { topic: "index" });
  expect(await socket.answer("w")).toContain('"ok":true');
  // Half of the snapshot went out: the rest of it still does not count.
  socket.drain(LIMIT * 16);
  index.push("x".repeat(LIMIT / 2));
  expect(socket.sent.at(-1)).toContain('"type":"event"');
  expect(socket.sent.some((frame) => frame.includes("resync_required"))).toBe(false);

  // Once the snapshot is out, a client that really falls behind on events still loses the topic.
  socket.drain(LIMIT * 16);
  index.push("y".repeat(LIMIT / 4));
  index.push("z".repeat(LIMIT));
  expect(JSON.parse(socket.sent.at(-1) ?? "")).toEqual({ type: "resync_required", topic: "index" });
  socket.connection.closed();
});
