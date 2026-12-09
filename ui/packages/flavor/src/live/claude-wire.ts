/** Daemon-owned Claude speech sockets with bounded frames and sanitized events (DMN-1609). */

type OpenRequest = { orgId: string } & ({ op: "stt-open"; chatId: string } | { op: "tts-open" });
export type ClaudeWireRequest = { id: string } & (
  | OpenRequest
  | { op: "stt-audio"; audio: string }
  | { op: "tts-text"; text: string }
  | { op: "stt-finish" | "tts-finish" | "stt-cancel" | "tts-cancel" | "poll" }
);

export type ClaudeWireEvent =
  | { type: "open" | "endpoint" }
  | { type: "transcript"; text: string }
  | { type: "audio"; audio: string }
  | { type: "end"; outcome: "ok" | "empty" }
  | { type: "end"; audioSentMs: number }
  | { type: "error"; message: string };

export type ClaudeWireResult = { events: ClaudeWireEvent[] };

type ClaudeSocket = Pick<WebSocket, "binaryType" | "readyState" | "bufferedAmount" | "close"> &
  Pick<EventTarget, "addEventListener"> & {
    send(frame: string | Uint8Array<ArrayBuffer>): void;
  };

export type ClaudeSocketFactory = (
  url: string,
  options: { headers: { Cookie: string; Origin: string } },
) => ClaudeSocket;

// The DOM constructor type omits Bun's options overload. Bun rejects redirects during upgrades.
const BunWebSocket = WebSocket as typeof WebSocket & {
  new (url: string, options: Bun.WebSocketOptions): WebSocket;
};
const bunSocket: ClaudeSocketFactory = (url, options) => new BunWebSocket(url, options);

type Stream = {
  kind: "stt" | "tts";
  socket: ClaudeSocket;
  events: { event: ClaudeWireEvent; size: number }[];
  eventBytes: number;
  pending: (string | Uint8Array<ArrayBuffer>)[];
  pendingBytes: number;
  finishing: boolean;
  closed: boolean;
  heartbeat?: ReturnType<typeof setInterval>;
  deadline?: ReturnType<typeof setTimeout>;
  lease?: ReturnType<typeof setTimeout>;
};

const eventBatchBytes = 256 * 1024;
const sendBufferBytes = 256 * 1024;
const encoder = new TextEncoder();

function runRequest(
  request: ClaudeWireRequest,
  streams: Map<string, Stream>,
  cookie: () => string,
  socketFactory: ClaudeSocketFactory,
): ClaudeWireResult {
  const problem = (message: string): ClaudeWireResult => ({ events: [{ type: "error", message }] });
  const { id, op } = request;
  if (typeof id !== "string" || id.length < 1 || id.length > 128) return problem("Invalid Claude voice stream id");

  function stop(stream: Stream) {
    stream.closed = true;
    clearInterval(stream.heartbeat);
    clearTimeout(stream.deadline);
    stream.pending.length = 0;
    stream.pendingBytes = 0;
    stream.socket.close();
  }

  function renewLease(stream: Stream) {
    clearTimeout(stream.lease);
    stream.lease = setTimeout(() => {
      streams.delete(id);
      if (!stream.closed) stop(stream);
    }, 30_000);
  }

  function queue(stream: Stream, event: ClaudeWireEvent) {
    // Include a comma per entry to bound the serialized batch (plus the result envelope).
    const size = encoder.encode(JSON.stringify(event)).length + 1;
    if (stream.events.length >= 256 || stream.eventBytes + size > 1024 * 1024) {
      const error = { type: "error", message: "Claude voice event buffer is full" } as const;
      const errorSize = encoder.encode(JSON.stringify(error)).length + 1;
      stream.events = [{ event: error, size: errorSize }];
      stream.eventBytes = errorSize;
      stop(stream);
      return;
    }
    stream.events.push({ event, size });
    stream.eventBytes += size;
  }

  function terminal(stream: Stream, event: ClaudeWireEvent) {
    if (stream.closed) return;
    queue(stream, event);
    if (!stream.closed) stop(stream);
  }

  function fail(stream: Stream, message = "Claude voice WebSocket failed") {
    terminal(stream, { type: "error", message });
  }

  function send(stream: Stream, frame: string | Uint8Array<ArrayBuffer>) {
    if (stream.closed) return;
    const size = typeof frame === "string" ? encoder.encode(frame).length : frame.byteLength;
    if (stream.socket.readyState === 0) {
      if (stream.pending.length >= 256 || stream.pendingBytes + size > sendBufferBytes) {
        fail(stream, "Claude voice send buffer is full");
        return;
      }
      stream.pending.push(frame);
      stream.pendingBytes += size;
    } else if (stream.socket.readyState === 1 && stream.socket.bufferedAmount + size <= sendBufferBytes) {
      try {
        stream.socket.send(frame);
      } catch {
        fail(stream);
      }
    } else {
      fail(stream, "Claude voice could not send a frame");
    }
  }

  function onMessage(stream: Stream, data: unknown) {
    if (stream.closed) return;
    if (stream.kind === "tts" && data instanceof ArrayBuffer) {
      const packet = new Uint8Array(data);
      if (packet.byteLength < 1 || packet.byteLength > 8192) {
        fail(stream, "Claude voice received an invalid audio packet");
        return;
      }
      let binary = "";
      for (const byte of packet) binary += String.fromCharCode(byte);
      queue(stream, { type: "audio", audio: btoa(binary) });
      return;
    }
    if (typeof data !== "string" || data.length > 128 * 1024) {
      fail(stream, "Claude voice received an invalid message");
      return;
    }
    let message: { type?: unknown; data?: unknown; outcome?: unknown; audio_sent_ms?: unknown } | null;
    try {
      message = JSON.parse(data);
    } catch {
      fail(stream, "Claude voice received an invalid message");
      return;
    }
    if (message?.type === "Error") {
      fail(stream);
    } else if (stream.kind === "stt") {
      // Acknowledgments and unrecognized notifications are not exposed.
      if (message?.type === "TranscriptText" && typeof message.data === "string") {
        if (message.data.length <= 16 * 1024) queue(stream, { type: "transcript", text: message.data });
        else fail(stream, "Claude voice transcript is too large");
      } else if (message?.type === "TranscriptEndpoint") {
        queue(stream, { type: "endpoint" });
      } else if (message?.type === "TranscriptStreamEnd") {
        if (message.outcome === "ok" || message.outcome === "empty") {
          terminal(stream, { type: "end", outcome: message.outcome });
        } else fail(stream);
      }
    } else if (message?.type === "SpeechComplete") {
      const ms = message.audio_sent_ms;
      if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) {
        terminal(stream, { type: "end", audioSentMs: ms });
      } else fail(stream);
    }
  }

  const existing = streams.get(id);
  if (op === "stt-open" || op === "tts-open") {
    if (existing) return problem("Claude voice stream id is already in use");
    if (streams.size >= 32) return problem("Too many Claude voice streams");
    const validId = (value: string) => typeof value === "string" && value.trim().length > 0 && value.length <= 128;
    if (!validId(request.orgId) || (op === "stt-open" && !validId(request.chatId)))
      return problem("Missing Claude organization or Dictate conversation id");
    const common = { client_platform: "web_claude_ai", language: "it", organization_uuid: request.orgId };
    const kind = op === "stt-open" ? "stt" : "tts";
    const path = kind === "stt" ? "speech_to_text/voice_stream" : "text_to_speech/text_stream";
    const params = new URLSearchParams(
      op === "stt-open"
        ? {
            ...common,
            encoding: "linear16",
            sample_rate: "16000",
            channels: "1",
            endpointing_ms: "300",
            utterance_end_ms: "1000",
            use_conversation_engine: "true",
            stt_provider: "deepgram-nova3",
            keepalive_ack: "true",
            conversation_uuid: request.chatId,
          }
        : { ...common, output_format: "opus_48000_32", voice: "it-dolce", tts_speed: "1.20" },
    );
    // A login-required error from the credential source belongs to the caller, not the event queue.
    const cookieHeader = cookie();
    let socket: ClaudeSocket;
    try {
      socket = socketFactory(`wss://claude.ai/api/ws/${path}?${params}`, {
        headers: { Cookie: cookieHeader, Origin: "https://claude.ai" },
      });
    } catch {
      return problem("Claude voice WebSocket failed");
    }
    socket.binaryType = "arraybuffer";
    const stream: Stream = {
      kind,
      socket,
      events: [],
      eventBytes: 0,
      pending: [],
      pendingBytes: 0,
      finishing: false,
      closed: false,
    };
    streams.set(id, stream);
    renewLease(stream);
    stream.deadline = setTimeout(() => fail(stream, "Claude voice WebSocket did not open"), 15_000);
    socket.addEventListener("open", () => {
      if (stream.closed) return;
      if (!stream.finishing) clearTimeout(stream.deadline);
      queue(stream, { type: "open" });
      const pending = stream.pending;
      stream.pending = [];
      stream.pendingBytes = 0;
      for (const frame of pending) send(stream, frame);
      if (kind === "stt" && !stream.finishing && !stream.closed) {
        stream.heartbeat = setInterval(() => send(stream, '{"type":"KeepAlive"}'), 5_000);
      }
    });
    socket.addEventListener("message", (event) =>
      onMessage(stream, event instanceof MessageEvent ? event.data : undefined),
    );
    socket.addEventListener("error", () => fail(stream));
    socket.addEventListener("close", () => fail(stream, "Claude voice WebSocket closed before completion"));
    return { events: [] };
  }

  if (op === "poll") {
    const events: ClaudeWireEvent[] = [];
    if (!existing) return problem("Claude voice stream was lost");
    let batchBytes = 16;
    for (const { event, size } of existing.events) {
      if (events.length === 48 || batchBytes + size > eventBatchBytes) break;
      events.push(event);
      batchBytes += size;
      existing.eventBytes -= size;
    }
    existing.events.splice(0, events.length);
    if (existing.closed && existing.events.length === 0) {
      clearTimeout(existing.lease);
      streams.delete(id);
    } else renewLease(existing);
    return { events };
  }

  if (!existing) {
    return op === "stt-cancel" || op === "tts-cancel" || op === "stt-audio"
      ? { events: [] }
      : problem("Claude voice stream is not open");
  }
  if (!op.startsWith(`${existing.kind}-`)) return problem("Claude voice operation does not match the stream");
  if (op === "stt-cancel" || op === "tts-cancel") {
    clearTimeout(existing.lease);
    streams.delete(id);
    if (!existing.closed) stop(existing);
    return { events: [] };
  }
  if (existing.closed || existing.finishing) {
    // A provider can finish while the owner still has PCM in flight. Keep the terminal event for poll.
    return op === "stt-audio" || op === "stt-finish"
      ? { events: [] }
      : problem("Claude voice stream is finishing or closed");
  }
  renewLease(existing);
  if (op === "stt-audio") {
    if (typeof request.audio !== "string" || request.audio.length > 48 * 1024)
      return problem("Invalid Claude PCM frame");
    let binary: string;
    try {
      binary = atob(request.audio);
    } catch {
      return problem("Invalid Claude PCM frame");
    }
    if (binary.length < 2 || binary.length % 2 !== 0) return problem("Invalid Claude PCM frame");
    send(
      existing,
      Uint8Array.from(binary, (byte) => byte.charCodeAt(0)),
    );
  } else if (op === "tts-text") {
    if (typeof request.text !== "string" || !request.text.length || request.text.length > 16 * 1024) {
      return problem("Invalid Claude speech text chunk");
    }
    send(existing, JSON.stringify({ type: "text_chunk", text: request.text }));
  } else if (op === "stt-finish" || op === "tts-finish") {
    existing.finishing = true;
    clearInterval(existing.heartbeat);
    clearTimeout(existing.deadline);
    existing.deadline = setTimeout(() => fail(existing, "Claude voice WebSocket did not finish"), 15_000);
    send(existing, op === "stt-finish" ? '{"type":"CloseStream"}' : '{"type":"close_stream"}');
  } else return problem("Unknown Claude voice operation");
  return { events: [] };
}

/**
 * One wire owns its speech sockets. Each id owns one socket; use separate ids for recognition and
 * synthesis. Send commands return immediate validation errors; poll drains at most 48 events and
 * 256 KiB per result, in order, including asynchronous failures. Each TTS audio event is exactly one
 * base64 Opus packet. Continue polling after finish until end or error; cancel drops queued events.
 */
export function createClaudeWire(cookie: () => string, socketFactory: ClaudeSocketFactory = bunSocket) {
  const streams = new Map<string, Stream>();
  return {
    request: (request: ClaudeWireRequest): ClaudeWireResult => runRequest(request, streams, cookie, socketFactory),
  };
}
