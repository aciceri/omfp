// The outbound limit of one connection (PRT-023) against a socket that never drains: a large snapshot answering a
// client that buffered nothing keeps its subscription, even though the socket buffers more than the limit after it.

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
