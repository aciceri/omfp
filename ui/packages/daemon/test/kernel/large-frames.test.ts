// A window that reads slowly against a real daemon (fake hosts, port 0, a temporary directory): frames far larger
// than the outbound limit wait in Bun's buffer without the frames after them being lost (PRT-630), and a thread whose
// session holds tens of megabytes of images reaches the window as a small snapshot whose images load over HTTP
// (DMN-1697). The slow window is a raw TCP socket speaking WebSocket that stops reading while the daemon answers.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { constants, inflateRawSync } from "node:zlib";
import { PROTOCOL_VERSION, threadTopic } from "@omfp/protocol";
import type { DaemonOptions, Feature } from "../../src/index.ts";
import { imageKey } from "../../src/kernel/thread-images.ts";
import { removeDir, type TestDaemon, testDaemon, within, client as wsClient } from "./support.ts";

const running: TestDaemon[] = [];

afterEach(async () => {
  for (const test of running.splice(0)) {
    await test.stop();
    removeDir(test);
  }
});

async function started(overrides: Partial<DaemonOptions> = {}, paths?: TestDaemon): Promise<TestDaemon> {
  const test = await testDaemon(overrides, paths);
  running.push(test);
  return test;
}

/** A frame the server sent: its opcode and payload. */
interface Frame {
  compressed: boolean;
  opcode: number;
  payload: Buffer;
}

/** A WebSocket client on a bare TCP socket, which can stop reading so that the daemon's side buffers what it sends. */
class SlowWindow {
  readonly #socket: Socket;
  /** What was received and not decoded yet, in chunks: joined once a whole frame is in. */
  #chunks: Buffer[] = [];
  #received = 0;
  /** The whole size (header and payload) of the frame being received, once its header is in. */
  #needed: number | undefined;
  readonly frames: unknown[] = [];
  readonly compressedBytes: number[] = [];
  /** The close code the server sent, if it closed. */
  closeCode: number | undefined;
  readonly #waiters = new Set<() => void>();

  private constructor(socket: Socket) {
    this.#socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.#chunks.push(chunk);
      this.#received += chunk.length;
      for (let frame = this.#frame(); frame !== undefined; frame = this.#frame()) {
        if (frame.opcode === 1) {
          if (frame.compressed) this.compressedBytes.push(frame.payload.length);
          const text = frame.compressed
            ? inflateRawSync(Buffer.concat([frame.payload, Buffer.from([0, 0, 255, 255])]), {
                finishFlush: constants.Z_SYNC_FLUSH,
              })
            : frame.payload;
          this.frames.push(JSON.parse(text.toString("utf8")));
        }
        if (frame.opcode === 8) this.closeCode = frame.payload.readUInt16BE(0);
      }
      for (const wake of this.#waiters) wake();
    });
    socket.on("close", () => {
      for (const wake of this.#waiters) wake();
    });
  }

  /** Opens the socket, upgrades it and completes `system.hello`. */
  static async open(test: TestDaemon, imageUrls = true, deflate = false): Promise<SlowWindow> {
    const url = new URL(test.daemon.url);
    const socket = connect(Number(url.port), url.hostname);
    await within("the TCP connection", new Promise<void>((resolve) => socket.once("connect", () => resolve())));
    socket.write(
      [
        `GET ${url.pathname} HTTP/1.1`,
        `Host: ${url.host}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${Buffer.alloc(16, 7).toString("base64")}`,
        "Sec-WebSocket-Version: 13",
        ...(deflate ? ["Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits"] : []),
        "",
        "",
      ].join("\r\n"),
    );
    const head = await within(
      "the WebSocket upgrade",
      new Promise<Buffer>((resolve) => {
        let received = Buffer.alloc(0);
        const read = (chunk: Buffer) => {
          received = Buffer.concat([received, chunk]);
          const end = received.indexOf("\r\n\r\n");
          if (end < 0) return;
          socket.off("data", read);
          if (end + 4 < received.length) socket.unshift(received.subarray(end + 4));
          resolve(received.subarray(0, end));
        };
        socket.on("data", read);
      }),
    );
    expect(head.toString("latin1")).toStartWith("HTTP/1.1 101");
    const window = new SlowWindow(socket);
    window.request("hello", "system.hello", {
      token: test.daemon.token,
      protocol: PROTOCOL_VERSION,
      client: "slow",
      ...(imageUrls ? { imageUrls } : {}),
    });
    await window.response("hello");
    return window;
  }

  /** Sends a request as one masked text frame. */
  request(id: string, method: string, params: unknown): void {
    const payload = Buffer.from(JSON.stringify({ type: "request", id, method, params }));
    // A zero masking key leaves the payload as it is.
    const length =
      payload.length < 126
        ? Buffer.from([0x80 | payload.length])
        : Buffer.from([0x80 | 126, payload.length >> 8, payload.length & 0xff]);
    this.#socket.write(Buffer.concat([Buffer.from([0x81]), length, Buffer.alloc(4), payload]));
  }

  /** Stops reading: what the daemon sends stays in its buffers. */
  pause(): void {
    this.#socket.pause();
  }

  resume(): void {
    this.#socket.resume();
  }

  /** The response to request `id`, received already or awaited. */
  async response(id: string): Promise<{ id: string; ok: boolean; result?: unknown }> {
    const find = () =>
      this.frames.find(
        (frame): frame is { id: string; ok: boolean; result?: unknown } =>
          typeof frame === "object" && frame !== null && "id" in frame && frame.id === id,
      );
    const wait = async () => {
      for (let found = find(); ; found = find()) {
        if (found !== undefined) return found;
        await new Promise<void>((wake) => {
          this.#waiters.add(wake);
        });
        this.#waiters.clear();
      }
    };
    return within(`the response to ${id}`, wait());
  }

  close(): void {
    this.#socket.destroy();
  }

  /** Resolves once the server sent its close frame. */
  async closed(): Promise<void> {
    while (this.closeCode === undefined) {
      await new Promise<void>((wake) => {
        this.#waiters.add(wake);
      });
      this.#waiters.clear();
    }
  }

  /** The next whole frame of what was received, taken off it. */
  #frame(): Frame | undefined {
    if (this.#needed === undefined) {
      const head = this.#join(Math.min(this.#received, 10));
      if (head.length < 2) return undefined;
      const short = (head[1] ?? 0) & 0x7f;
      const offset = short === 126 ? 4 : short === 127 ? 10 : 2;
      if (head.length < offset) return undefined;
      const length = short === 126 ? head.readUInt16BE(2) : short === 127 ? Number(head.readBigUInt64BE(2)) : short;
      this.#needed = offset + length;
    }
    if (this.#received < this.#needed) return undefined;
    const data = this.#join(this.#received);
    const short = (data[1] ?? 0) & 0x7f;
    const offset = short === 126 ? 4 : short === 127 ? 10 : 2;
    const frame = {
      compressed: ((data[0] ?? 0) & 0x40) !== 0,
      opcode: (data[0] ?? 0) & 0x0f,
      payload: data.subarray(offset, this.#needed),
    };
    this.#chunks = [data.subarray(this.#needed)];
    this.#received = data.length - this.#needed;
    this.#needed = undefined;
    return frame;
  }

  /** At least the first `bytes` received, in one buffer: the chunks joined when one does not hold them. */
  #join(bytes: number): Buffer {
    const first = this.#chunks[0] ?? Buffer.alloc(0);
    if (first.length >= bytes) return first;
    const joined = Buffer.concat(this.#chunks);
    this.#chunks = [joined];
    return joined;
  }
}

/** Waits until the daemon's microtasks and the sends they make ran. */
function settled(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Far more than Bun's own backpressure limit (16 MiB) plus what the loopback's kernel buffers hold. */
const LARGE = 40 * 1024 * 1024;

// spec: PRT-630
test("a response far beyond the outbound limit to a window that is not reading loses none of the frames after it", async () => {
  const called = { large: Promise.withResolvers<void>(), small: Promise.withResolvers<void>() };
  const methods: Feature = {
    install(k) {
      k.methods.define("test.large", () => {
        called.large.resolve();
        return { text: "x".repeat(LARGE) };
      });
      k.methods.define("test.small", () => {
        called.small.resolve();
        return { text: "after" };
      });
    },
  };
  const test = await started({ features: [methods] });
  const window = await SlowWindow.open(test);
  window.pause();
  window.request("large", "test.large", {});
  await within("test.large", called.large.promise);
  await settled();
  window.request("small", "test.small", {});
  await within("test.small", called.small.promise);
  await settled();
  // The daemon buffers most of the large answer, and the small one behind it.
  window.resume();
  expect((await window.response("large")).ok).toBe(true);
  expect(await window.response("small")).toMatchObject({ ok: true, result: { text: "after" } });
  window.close();
});

/** A session file of a thread that read `count` screenshots of `bytes` bytes each, inline as pi writes them. */
const PREVIEW = Buffer.from("nested preview bytes").toString("base64");

function sessionWithImages(
  cwd: string,
  count: number,
  bytes: number,
  prompt = "Look at the screenshots.",
): { transcript: string; images: string[] } {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const images = Array.from({ length: count }, (_, index) => Buffer.alloc(bytes, index + 1).toString("base64"));
  const messages = [
    { role: "user", content: [{ type: "text", text: prompt }], timestamp: 1 },
    ...images.flatMap((data, index) => [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: `call-${index}`, name: "read", arguments: { path: `shot-${index}.png` } }],
        stopReason: "toolUse",
        timestamp: 2,
      },
      {
        role: "toolResult",
        toolCallId: `call-${index}`,
        toolName: "read",
        isError: false,
        content: [
          { type: "text", text: "Read image file [image/png]" },
          {
            type: "image",
            mimeType: "image/png",
            data,
            ...(index === 0 && { preview: { type: "image", mimeType: "image/png", data: PREVIEW } }),
          },
        ],
        timestamp: 3,
      },
    ]),
  ];
  const entries = [
    { type: "session", version: 3, id: "big", timestamp, cwd },
    ...messages.map((message, index) => ({
      type: "message",
      id: `m${index}`,
      parentId: index === 0 ? null : `m${index - 1}`,
      timestamp,
      message,
    })),
  ];
  return { transcript: `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, images };
}

// spec: PRT-630
test("a window that leaves more than the buffer limit unread is closed and reconnects, rather than wait for good", async () => {
  let calls = 0;
  const answered = Promise.withResolvers<void>();
  const large: Feature = {
    install(k) {
      k.methods.define("test.large", () => {
        if (++calls === 2) answered.resolve();
        return { text: "x".repeat(LARGE) };
      });
    },
  };
  const test = await started({ features: [large], bufferLimitBytes: 8 * 1024 * 1024 });
  const window = await SlowWindow.open(test);
  window.pause();
  // Each answer is far beyond the limit: the first goes out, and the socket then buffers more than the limit.
  for (let index = 0; index < 3; index++) window.request(`large-${index}`, "test.large", {});
  await within("the second call", answered.promise);
  await settled();
  window.resume();
  expect((await window.response("large-0")).ok).toBe(true);
  await within("the close", window.closed());
  expect(window.closeCode).toBe(1013);
  window.close();
  // The client's next connection works.
  const next = await SlowWindow.open(test);
  next.close();
});

// spec: PRT-021, PRT-630
test("large thread snapshots shrink on the wire and decode independently to the same complete state", async () => {
  const first = await started();
  const creator = wsClient(first.daemon);
  const [workspace] = (await creator.call("workspaces.list", {})).workspaces;
  const thread = await creator.call("threads.create", { workspace: { id: workspace?.id ?? "" } });
  creator.close();
  await first.stop();
  running.splice(running.indexOf(first), 1);
  const sessions = join(first.dataDir, "threads", thread.id, "sessions");
  mkdirSync(sessions, { recursive: true });
  const text = Array.from({ length: 12000 }, (_, i) => `line ${i} — test output for a long conversation`).join("\n");
  writeFileSync(join(sessions, "2026-01-01_big.jsonl"), sessionWithImages("/", 0, 0, text).transcript);
  const daemon = await started({ model: { provider: "fake", id: "resume-history" } }, first);
  const plain = await SlowWindow.open(daemon);
  const compressed = await SlowWindow.open(daemon, true, true);
  try {
    const params = { topic: threadTopic(thread.id) };
    plain.request("plain", "subscribe", params);
    const snapshot = (await plain.response("plain")).result;
    expect(JSON.stringify(snapshot)).toContain("line 11999");
    expect(plain.compressedBytes).toEqual([]);
    for (const id of ["first", "again"]) {
      compressed.request(id, "subscribe", params);
      expect((await compressed.response(id)).result).toEqual(snapshot);
    }
    expect(compressed.compressedBytes).toHaveLength(2);
    for (const bytes of compressed.compressedBytes) expect(bytes).toBeLessThan(Buffer.byteLength(text) / 2);
  } finally {
    plain.close();
    compressed.close();
  }
});

// spec: DMN-1697, PRT-630
test("a thread whose session holds tens of megabytes of images reaches a slow window as a small snapshot", async () => {
  const first = await started();
  const creator = wsClient(first.daemon);
  const [workspace] = (await creator.call("workspaces.list", {})).workspaces;
  const thread = await creator.call("threads.create", { workspace: { id: workspace?.id ?? "" } });
  creator.close();
  await first.stop();
  running.splice(running.indexOf(first), 1);
  const sessions = join(first.dataDir, "threads", thread.id, "sessions");
  mkdirSync(sessions, { recursive: true });
  const file = join(sessions, "2026-01-01_big.jsonl");
  // Twelve screenshots of 2.5 MB: about 40 MB of base64, as a thread that took a screenshot at every step.
  const { transcript, images } = sessionWithImages("/", 12, 2_500_000);
  writeFileSync(file, transcript);

  const test = await started({ model: { provider: "fake", id: "resume-history" } }, first);
  const window = await SlowWindow.open(test);
  window.pause();
  window.request("thread", "subscribe", { topic: threadTopic(thread.id) });
  window.request("index", "subscribe", { topic: "index" });
  window.resume();
  const snapshot = await window.response("thread");
  expect(snapshot.ok).toBe(true);
  expect((await window.response("index")).ok).toBe(true);
  const text = JSON.stringify(snapshot.result);
  expect(text.length).toBeLessThan(64 * 1024);
  const urls = [...text.matchAll(/"url":"([^"]+)"/g)].map((match) => match[1] ?? "");
  expect(urls).toHaveLength(images.length + 1);
  expect(text).not.toContain(PREVIEW);
  window.request("state", "thread.state", { threadId: thread.id });
  const state = await window.response("state");
  expect(state.ok).toBe(true);
  expect(JSON.stringify(state.result)).toContain(urls[0] ?? "missing URL");
  expect(JSON.stringify(state.result)).not.toContain(PREVIEW);
  expect(text).not.toContain(images[0]?.slice(0, 64) ?? "");
  window.close();

  // A v1 window already open before an upgrade does not advertise URLs and still sees bytes.
  const legacy = await SlowWindow.open(test, false);
  try {
    legacy.request("thread", "subscribe", { topic: threadTopic(thread.id) });
    const old = await legacy.response("thread");
    expect(JSON.stringify(old.result).includes(images[0] ?? "")).toBe(true);
    legacy.request("state", "thread.state", { threadId: thread.id });
    const oldState = await legacy.response("state");
    expect(oldState.ok).toBe(true);
    const oldStateText = JSON.stringify(oldState.result);
    expect(oldStateText.includes(PREVIEW)).toBe(true);
    expect(oldStateText.includes(urls[0] ?? "missing URL")).toBe(false);
  } finally {
    legacy.close();
  }

  // Each image loads from its URL, named by the hash of its type and data.
  const base = new URL(test.daemon.url.replace(/^ws/, "http"));
  const url = urls.find((candidate) => candidate.endsWith(imageKey("image/png", images[0] ?? ""))) ?? "";
  const second = urls.find((candidate) => candidate.endsWith(imageKey("image/png", PREVIEW))) ?? "";
  expect(url).toEndWith(`/${thread.id}/${imageKey("image/png", images[0] ?? "")}`);
  const response = await fetch(new URL(url, base));
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(response.headers.get("cache-control")).toContain("immutable");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from(images[0] ?? "", "base64"));
  expect(Buffer.from(await (await fetch(new URL(second, base))).arrayBuffer())).toEqual(Buffer.from(PREVIEW, "base64"));
  const unknown = await fetch(new URL(`${url.slice(0, url.lastIndexOf("/"))}/${"0".repeat(64)}`, base));
  expect(unknown.status).toBe(404);
  const otherThread = await fetch(new URL(url.replace(thread.id, "nothread"), base));
  expect(otherThread.status).toBe(404);
  // The session file stays as pi wrote it.
  expect(readFileSync(file, "utf8")).toBe(transcript);
});
