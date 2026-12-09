/** Receive-only Bun transport probe for the first-party Claude voice WebSocket (DMN-1614). */

const ORIGIN = "https://claude.ai";
const MAX_COOKIE_BYTES = 8 * 1024;
const MAX_EVENT_BYTES = 256 * 1024;
const MAX_TIMEOUT_MS = 60_000;

export interface NativeVoiceSocketOptions {
  organizationId: string;
  chatId: string;
  /** Cookie header already selected and authorized for this first-party endpoint by the trusted caller. */
  cookieHeader: string;
  /** Cancels the upgrade or ends observation after upgrade. */
  signal?: AbortSignal;
  /** Upgrade deadline in milliseconds (default 15 seconds, maximum 60 seconds). */
  timeoutMs?: number;
  /** Receives untrusted JSON objects; do not log payloads that may contain private content. */
  onEvent?(event: Readonly<Record<string, unknown>>): void;
}

export type NativeVoiceCloseReason = "closed" | "aborted" | "failed";

export interface NativeVoiceSocket {
  /** Stop observing and release the connection. Idempotent. */
  close(): void;
  /** Terminal outcome, without peer-supplied close reasons or diagnostics. */
  readonly closed: Promise<NativeVoiceCloseReason>;
}

interface ProbeSocket extends Pick<EventTarget, "addEventListener" | "removeEventListener"> {
  terminate(): void;
}

/** Test seam only. A replacement receives the synthetic cookie along with the fixed destination. */
export type NativeVoiceSocketFactory = (url: string, headers: Readonly<Record<string, string>>) => ProbeSocket;

const connectNative: NativeVoiceSocketFactory = (url, headers) => {
  // Bun's WebSocket supports explicit headers and terminate(); lib.dom's declaration does not.
  const BunSocket = WebSocket as unknown as new (
    url: string,
    options: { headers: Readonly<Record<string, string>> },
  ) => ProbeSocket;
  return new BunSocket(url, { headers });
};

function pathSegment(id: string): boolean {
  return typeof id === "string" && id.length > 0 && id.length <= 128 && !/[^A-Za-z0-9_-]/.test(id);
}

/** Opens at the HTTP upgrade; no client app frames, redirect following, credential lookup or event-schema guesses. */
export async function openNativeVoiceSocket(
  options: NativeVoiceSocketOptions,
  connect: NativeVoiceSocketFactory = connectNative,
): Promise<NativeVoiceSocket> {
  const { organizationId, chatId, cookieHeader, signal, timeoutMs = 15_000, onEvent } = options;
  if (signal?.aborted) throw new Error("native voice connection aborted");
  if (!pathSegment(organizationId) || !pathSegment(chatId)) throw new Error("invalid native voice identifiers");
  if (
    typeof cookieHeader !== "string" ||
    cookieHeader.length > MAX_COOKIE_BYTES ||
    /[^\x20-\x7e]/.test(cookieHeader) ||
    cookieHeader.trim() === ""
  ) {
    throw new Error("invalid native voice cookie header");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error("invalid native voice connection timeout");
  }

  let socket: ProbeSocket;
  try {
    // Bun rejects a non-101 response without following redirects, so the Cookie stays on this request.
    socket = connect(`wss://claude.ai/api/ws/voice/organizations/${organizationId}/chat_conversations/${chatId}`, {
      Origin: ORIGIN,
      Cookie: cookieHeader,
    });
  } catch {
    throw new Error("native voice connection failed");
  }

  const upgrade = Promise.withResolvers<NativeVoiceSocket>();
  const closed = Promise.withResolvers<NativeVoiceCloseReason>();
  let opened = false;
  let finished = false;
  const session: NativeVoiceSocket = { close: () => finish("closed"), closed: closed.promise };

  function finish(reason: NativeVoiceCloseReason, message = "native voice connection failed", terminate = true): void {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    socket.removeEventListener("open", open);
    socket.removeEventListener("message", messageReceived);
    socket.removeEventListener("error", fail);
    socket.removeEventListener("close", peerClosed);
    if (terminate) {
      try {
        socket.terminate();
      } catch {
        // Do not leak diagnostics from transport teardown.
      }
    }
    if (!opened) upgrade.reject(new Error(message));
    closed.resolve(reason);
  }

  const open = () => {
    opened = true;
    clearTimeout(timer);
    upgrade.resolve(session);
  };
  const abort = () => finish("aborted", "native voice connection aborted");
  const fail = () => finish("failed");
  const peerClosed = () => finish("closed", undefined, false);
  const messageReceived = (event: Event) => {
    if (!opened || onEvent === undefined) return;
    const data: unknown = (event as MessageEvent).data;
    if (typeof data !== "string" || data.length > MAX_EVENT_BYTES || Buffer.byteLength(data) > MAX_EVENT_BYTES) return;
    let decoded: unknown;
    try {
      decoded = JSON.parse(data);
    } catch {
      return;
    }
    if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) return;
    try {
      onEvent(decoded as Record<string, unknown>);
    } catch {
      fail();
    }
  };

  const timer = setTimeout(() => finish("failed", "native voice connection timed out"), timeoutMs);
  socket.addEventListener("open", open, { once: true });
  socket.addEventListener("message", messageReceived);
  socket.addEventListener("error", fail);
  socket.addEventListener("close", peerClosed);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  return upgrade.promise;
}
