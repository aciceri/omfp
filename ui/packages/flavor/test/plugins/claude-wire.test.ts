import { describe, expect, test } from "bun:test";
import { type ClaudeWireRequest, type ClaudeWireResult, claudeWireSource } from "../../src/live/claude-wire";

class FakeSocket extends EventTarget {
  readyState = 0;
  binaryType = "blob";
  bufferedAmount = 0;
  sent: (string | Uint8Array)[] = [];
  constructor(readonly url: string) {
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

function page(origin = "https://claude.ai", topLevel = true) {
  const sockets: FakeSocket[] = [];
  const window = {
    location: { origin },
    get top(): unknown {
      return topLevel ? this : {};
    },
    get document(): never {
      throw new Error("unexpected document access");
    },
  };
  const WebSocket = class extends FakeSocket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  };
  const intervals = new Map<number, () => void>();
  const timeouts = new Map<number, () => void>();
  let timer = 0;
  function schedule(timers: Map<number, () => void>, fn: () => void) {
    timers.set(++timer, fn);
    return timer;
  }
  function call(request: ClaudeWireRequest): ClaudeWireResult {
    // Execute the emitted JavaScript, in the same page across independently evaluated commands.
    return new Function(
      "window",
      "WebSocket",
      "setInterval",
      "clearInterval",
      "setTimeout",
      "clearTimeout",
      `return ${claudeWireSource(request)};`,
    )(
      window,
      WebSocket,
      (fn: () => void) => schedule(intervals, fn),
      (key: number) => intervals.delete(key),
      (fn: () => void) => schedule(timeouts, fn),
      (key: number) => timeouts.delete(key),
    );
  }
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
      for (const fn of [...intervals.values()]) fn();
    },
    expireTimeouts: () => {
      for (const fn of [...timeouts.values()]) fn();
    },
  };
}

describe("Claude voice browser wire", () => {
  // spec: DMN-1604
  test("sends 16 kHz mono PCM, KeepAlive and CloseStream and reads cumulative STT events", () => {
    const browser = page();
    const { call, poll } = browser;
    expect(call({ id, op: "stt-open", orgId, chatId }).events).toEqual([]);
    const socket = browser.socket();
    const url = new URL(socket.url);
    expect(url.origin + url.pathname).toBe("wss://claude.ai/api/ws/speech_to_text/voice_stream");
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
    browser.tickIntervals();
    socket.receive('{"type":"KeepAliveAck"}');
    call({ id, op: "stt-audio", audio: "AQA=" });
    call({ id, op: "stt-finish" });
    browser.tickIntervals();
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

  // spec: DMN-1604
  test("queues TTS chunks and finish in order and preserves each Opus packet", () => {
    const browser = page();
    const { call, poll } = browser;
    call({ id, op: "tts-open", orgId, chatId });
    const socket = browser.socket();
    const url = new URL(socket.url);
    expect(url.origin + url.pathname).toBe("wss://claude.ai/api/ws/text_to_speech/text_stream");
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

  // spec: DMN-1604
  test("refuses other origins and frames and cancels without late events", () => {
    for (const browser of [page("https://claude.ai.example.org"), page("http://claude.ai"), page(undefined, false)]) {
      expect(browser.call({ id, op: "stt-open", orgId, chatId }).events[0]?.type).toBe("error");
      expect(browser.sockets).toHaveLength(0);
    }
    const browser = page();
    browser.call({ id, op: "stt-open", orgId, chatId });
    const socket = browser.socket();
    browser.call({ id, op: "stt-cancel" });
    socket.connect();
    socket.receive('{"type":"TranscriptText","data":"late"}');
    browser.tickIntervals();
    expect(socket.sent).toEqual([]);
    expect(browser.poll()).toEqual([{ type: "error", message: "Claude voice stream was lost" }]);
    expect(browser.call({ id, op: "stt-open", orgId, chatId }).events).toEqual([]);
  });

  // spec: DMN-1604
  test("batches packet events without changing boundaries and closes on queue overflow", () => {
    const browser = page();
    browser.call({ id, op: "tts-open", orgId, chatId });
    const socket = browser.socket();
    socket.connect();
    expect(browser.poll()).toEqual([{ type: "open" }]);
    for (let n = 0; n < 60; n++) socket.receive(Uint8Array.of(n).buffer);
    expect(browser.poll()).toEqual(
      Array.from({ length: 48 }, (_, n) => ({ type: "audio", audio: btoa(String.fromCharCode(n)) })),
    );
    expect(browser.poll()).toEqual(
      Array.from({ length: 12 }, (_, n) => ({ type: "audio", audio: btoa(String.fromCharCode(n + 48)) })),
    );
    const largePacket = new ArrayBuffer(8192);
    for (let n = 0; n < 30; n++) socket.receive(largePacket);
    const first = browser.poll();
    expect(first).toHaveLength(23);
    expect(JSON.stringify({ events: first }).length).toBeLessThanOrEqual(256 * 1024);
    expect(browser.poll()).toHaveLength(7);
    for (let n = 0; n < 300; n++) socket.receive(Uint8Array.of(n).buffer);
    expect(socket.readyState).toBe(3);
    expect(browser.poll()).toEqual([{ type: "error", message: "Claude voice event buffer is full" }]);
  });

  // spec: DMN-1604
  test("reports generic failures without leaking provider event details and expires abandoned sockets", () => {
    const browser = page();
    browser.call({ id, op: "stt-open", orgId, chatId });
    const socket = browser.socket();
    socket.dispatchEvent(new MessageEvent("error", { data: "private server details" }));
    expect(browser.poll()).toEqual([{ type: "error", message: "Claude voice WebSocket failed" }]);
    browser.call({ id, op: "stt-open", orgId, chatId });
    const next = browser.socket(1);
    next.connect();
    browser.expireTimeouts();
    expect(next.readyState).toBe(3);
    expect(browser.poll()).toEqual([{ type: "error", message: "Claude voice stream was lost" }]);
  });
});
