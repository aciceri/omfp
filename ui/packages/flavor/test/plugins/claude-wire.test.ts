import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { type ClaudeSocketFactory, createClaudeWire } from "../../src/live/claude-wire";

class FakeSocket extends EventTarget {
  readyState: WebSocket["readyState"] = 0;
  binaryType: BinaryType = "blob";
  bufferedAmount = 0;
  sent: (string | Uint8Array)[] = [];
  constructor(
    readonly url: string,
    readonly headers: Parameters<ClaudeSocketFactory>[1]["headers"],
  ) {
    super();
  }
  send(data: string | Uint8Array) {
    if (this.readyState !== 1) throw new Error("not open");
    this.sent.push(data);
  }
  connect() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  receive(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}

const orgId = "org+abc";
const chatId = "chat/def";
const id = "stream";

const reset: (() => void)[] = [];
afterEach(() => {
  for (const restore of reset.splice(0).reverse()) restore();
});

function wire(cookie = () => "sessionKey=fake-session") {
  const sockets: FakeSocket[] = [];
  const { request: call } = createClaudeWire(cookie, (url, { headers }) => {
    const socket = new FakeSocket(url, headers);
    sockets.push(socket);
    return socket;
  });
  // Drive the real wire's timer callbacks without waiting or rewriting its implementation.
  const intervals = spyOn(globalThis, "setInterval");
  const stopInterval = spyOn(globalThis, "clearInterval");
  const timeouts = spyOn(globalThis, "setTimeout");
  const stopTimeout = spyOn(globalThis, "clearTimeout");
  reset.push(() => {
    for (const timer of intervals.mock.results) if (timer.type === "return") clearInterval(timer.value);
    for (const timer of timeouts.mock.results) if (timer.type === "return") clearTimeout(timer.value);
    intervals.mockRestore();
    stopInterval.mockRestore();
    timeouts.mockRestore();
    stopTimeout.mockRestore();
  });
  return {
    call,
    sockets,
    socket(index = 0) {
      const socket = sockets[index];
      if (!socket) throw new Error(`Missing socket ${index}`);
      return socket;
    },
    poll: () => call({ id, op: "poll" }).events,
    tickIntervals: () => {
      for (const [index, [fn]] of [...intervals.mock.calls].entries()) {
        const timer = intervals.mock.results[index];
        if (timer?.type === "return" && !stopInterval.mock.calls.some(([stopped]) => stopped === timer.value)) fn();
      }
    },
    expireTimeouts: (ms: number) => {
      for (const [index, [fn, delay]] of [...timeouts.mock.calls].entries()) {
        const timer = timeouts.mock.results[index];
        if (delay === ms && timer?.type === "return" && !stopTimeout.mock.calls.some(([t]) => t === timer.value)) {
          clearTimeout(timer.value);
          fn();
        }
      }
    },
  };
}

describe("Claude voice daemon wire", () => {
  // spec: DMN-1609
  test("sends 16 kHz mono PCM, KeepAlive and CloseStream and reads cumulative STT events", () => {
    const harness = wire();
    const { call, poll } = harness;
    expect(call({ id, op: "stt-open", orgId, chatId }).events).toEqual([]);
    const socket = harness.socket();
    const url = new URL(socket.url);
    expect(url.origin + url.pathname).toBe("wss://claude.ai/api/ws/speech_to_text/voice_stream");
    expect(socket.headers).toEqual({ Cookie: "sessionKey=fake-session", Origin: "https://claude.ai" });
    expect(Object.fromEntries(url.searchParams)).toEqual({
      encoding: "linear16",
      sample_rate: "16000",
      channels: "1",
      endpointing_ms: "300",
      utterance_end_ms: "1000",
      language: "it",
      use_conversation_engine: "true",
      stt_provider: "deepgram-nova3",
      keepalive_ack: "true",
      client_platform: "web_claude_ai",
      conversation_uuid: chatId,
      organization_uuid: orgId,
    });
    call({ id, op: "stt-audio", audio: "//8AgA==" });
    expect(socket.sent).toEqual([]);
    socket.connect();
    harness.tickIntervals();
    socket.receive('{"type":"KeepAliveAck"}');
    call({ id, op: "stt-audio", audio: "AQA=" });
    call({ id, op: "stt-finish" });
    harness.tickIntervals();
    expect(socket.sent).toEqual([
      Uint8Array.of(255, 255, 0, 128),
      '{"type":"KeepAlive"}',
      Uint8Array.of(1, 0),
      '{"type":"CloseStream"}',
    ]);
    socket.receive('{"type":"TranscriptText","data":"one"}');
    socket.receive('{"type":"TranscriptText","data":"one two"}');
    socket.receive('{"type":"TranscriptEndpoint"}');
    socket.receive('{"type":"TranscriptStreamEnd","outcome":"ok"}');
    expect(call({ id, op: "stt-audio", audio: "AQA=" }).events).toEqual([]);
    expect(poll()).toEqual([
      { type: "open" },
      { type: "transcript", text: "one" },
      { type: "transcript", text: "one two" },
      { type: "endpoint" },
      { type: "end", outcome: "ok" },
    ]);
    expect(socket.readyState).toBe(3);
    expect(poll()).toEqual([{ type: "error", message: "Claude voice stream was lost" }]);
  });

  // spec: DMN-1609
  test("queues TTS chunks and finish in order and preserves each Opus packet", () => {
    const harness = wire();
    const { call, poll } = harness;
    call({ id, op: "tts-open", orgId, chatId });
    const socket = harness.socket();
    const url = new URL(socket.url);
    expect(url.origin + url.pathname).toBe("wss://claude.ai/api/ws/text_to_speech/text_stream");
    expect(socket.headers).toEqual({ Cookie: "sessionKey=fake-session", Origin: "https://claude.ai" });
    expect(Object.fromEntries(url.searchParams)).toEqual({
      output_format: "opus_48000_32",
      voice: "it-dolce",
      tts_speed: "1.20",
      client_platform: "web_claude_ai",
      language: "it",
      organization_uuid: orgId,
    });
    const first = 'Say "hi" — ciao';
    call({ id, op: "tts-text", text: first });
    call({ id, op: "tts-text", text: "!" });
    call({ id, op: "tts-finish" });
    socket.connect();
    expect(socket.binaryType).toBe("arraybuffer");
    expect(socket.sent.map((frame) => JSON.parse(String(frame)))).toEqual([
      { type: "text_chunk", text: first },
      { type: "text_chunk", text: "!" },
      { type: "close_stream" },
    ]);
    socket.receive(Uint8Array.of(0, 255, 9).buffer);
    socket.receive(Uint8Array.of(2, 1).buffer);
    socket.receive('{"type":"SpeechComplete","audio_sent_ms":40}');
    expect(poll()).toEqual([
      { type: "open" },
      { type: "audio", audio: "AP8J" },
      { type: "audio", audio: "AgE=" },
      { type: "end", audioSentMs: 40 },
    ]);
    expect(poll()).toEqual([{ type: "error", message: "Claude voice stream was lost" }]);
  });

  // spec: DMN-1609
  test("only asks for credentials on valid opens and leaves login-required errors to the caller", () => {
    class LoginRequired extends Error {}
    const login = new LoginRequired("Claude login required");
    let reads = 0;
    const harness = wire(() => {
      reads++;
      if (reads === 1) throw login;
      return "sessionKey=fresh-fake-session";
    });
    expect(harness.call({ id, op: "stt-open", orgId: "", chatId }).events[0]?.type).toBe("error");
    harness.poll();
    expect(reads).toBe(0);
    expect(() => harness.call({ id, op: "stt-open", orgId, chatId })).toThrow(login);
    expect(harness.sockets).toHaveLength(0);
    expect(harness.call({ id, op: "stt-open", orgId, chatId }).events).toEqual([]);
    expect(harness.socket().headers.Cookie).toBe("sessionKey=fresh-fake-session");
    expect(harness.call({ id, op: "tts-open", orgId, chatId }).events[0]?.type).toBe("error");
    harness.poll();
    expect(reads).toBe(2);
  });

  // spec: DMN-1609
  test("reports sanitized handshake failures without exposing the Cookie header", () => {
    const secret = "sessionKey=fake-session";
    const { request } = createClaudeWire(
      () => secret,
      () => {
        throw new Error(`synthetic handshake failed with ${secret}`);
      },
    );
    expect(request({ id, op: "tts-open", orgId, chatId })).toEqual({
      events: [{ type: "error", message: "Claude voice WebSocket failed" }],
    });
  });

  // spec: DMN-1609
  test("Bun rejects WebSocket upgrade redirects without making a second request", async () => {
    const headers = { Cookie: "sessionKey=fake-session", Origin: "https://claude.ai" };
    const seen: { path: string; cookie: string | null; origin: string | null }[] = [];
    const redirected = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        seen.push({ path: new URL(request.url).pathname, cookie: request.headers.get("cookie"), origin: null });
        return new Response(null, { status: 410 });
      },
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        seen.push({ path, cookie: request.headers.get("cookie"), origin: request.headers.get("origin") });
        const status = Number(path.slice(1));
        return Number.isInteger(status) && status >= 300 && status < 400
          ? new Response(null, { status, headers: { Location: `ws://127.0.0.1:${redirected.port}/redirect` } })
          : new Response(null, { status: 410 });
      },
    });
    let socket: WebSocket | undefined;
    try {
      const BunWebSocket = WebSocket as typeof WebSocket & {
        new (url: string, options: Bun.WebSocketOptions): WebSocket;
      };
      const codes = [301, 302, 303, 307, 308];
      for (const code of codes) {
        socket = new BunWebSocket(`ws://127.0.0.1:${server.port}/${code}`, { headers });
        const closed = Promise.withResolvers<CloseEvent>();
        socket.addEventListener("close", closed.resolve, { once: true });
        expect((await closed.promise).code).toBe(1006);
      }
      expect(seen).toEqual(codes.map((code) => ({ path: `/${code}`, cookie: headers.Cookie, origin: headers.Origin })));
    } finally {
      socket?.close();
      server.stop(true);
      redirected.stop(true);
    }
  });

  // spec: DMN-1609
  test("cancels without late events", () => {
    const harness = wire();
    harness.call({ id, op: "stt-open", orgId, chatId });
    const socket = harness.socket();
    harness.call({ id, op: "stt-cancel" });
    socket.connect();
    socket.receive('{"type":"TranscriptText","data":"late"}');
    harness.tickIntervals();
    expect(socket.sent).toEqual([]);
    expect(harness.poll()).toEqual([{ type: "error", message: "Claude voice stream was lost" }]);
    expect(harness.call({ id, op: "stt-open", orgId, chatId }).events).toEqual([]);
  });

  // spec: DMN-1609
  test("batches packet events without changing boundaries and closes on queue overflow", () => {
    const harness = wire();
    harness.call({ id, op: "tts-open", orgId, chatId });
    const socket = harness.socket();
    socket.connect();
    expect(harness.poll()).toEqual([{ type: "open" }]);
    for (let n = 0; n < 60; n++) socket.receive(Uint8Array.of(n).buffer);
    expect(harness.poll()).toEqual(
      Array.from({ length: 48 }, (_, n) => ({ type: "audio", audio: btoa(String.fromCharCode(n)) })),
    );
    expect(harness.poll()).toEqual(
      Array.from({ length: 12 }, (_, n) => ({ type: "audio", audio: btoa(String.fromCharCode(n + 48)) })),
    );
    const largePacket = new ArrayBuffer(8192);
    for (let n = 0; n < 30; n++) socket.receive(largePacket);
    const first = harness.poll();
    expect(first).toHaveLength(23);
    expect(JSON.stringify({ events: first }).length).toBeLessThanOrEqual(256 * 1024);
    expect(harness.poll()).toHaveLength(7);
    for (let n = 0; n < 300; n++) socket.receive(Uint8Array.of(n).buffer);
    expect(socket.readyState).toBe(3);
    expect(harness.poll()).toEqual([{ type: "error", message: "Claude voice event buffer is full" }]);
  });

  // spec: DMN-1609
  test("reports generic failures without leaking provider event details and expires abandoned sockets", () => {
    const harness = wire();
    harness.call({ id, op: "stt-open", orgId, chatId });
    const socket = harness.socket();
    socket.dispatchEvent(new MessageEvent("error", { data: "private server details" }));
    expect(harness.poll()).toEqual([{ type: "error", message: "Claude voice WebSocket failed" }]);
    harness.call({ id, op: "stt-open", orgId, chatId });
    const next = harness.socket(1);
    next.connect();
    harness.expireTimeouts(30_000);
    expect(next.readyState).toBe(3);
    expect(harness.poll()).toEqual([{ type: "error", message: "Claude voice stream was lost" }]);
  });
});
