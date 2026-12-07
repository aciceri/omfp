/**
 * Signaling and sideband of a live voice call (port of omp 19.4.0's `live/transport.ts`, caller-owned peer only): the
 * window's WebRTC offer goes to the realtime endpoint, whose SDP answer goes back to the window, which then talks to
 * the endpoint directly (audio and its `oai-events` data channel); the user host keeps the call's sideband WebSocket,
 * where it reads transcripts and delegations and appends the agent's answers.
 *
 * The endpoint is Codex realtime, with omfp's `openai-codex` (ChatGPT) login (`ctx.auth.token`), unless the plugin's
 * `endpoint` option (else `OMFP_LIVE_ENDPOINT`) names a stand-in speaking the same realtime calls
 * (`{base}/realtime/calls`, sideband `{base}/realtime?call_id=<id>`, bearer `apiKey` / `OMFP_LIVE_API_KEY` when set),
 * as omp's `live.endpoint` setting does: tests use one.
 */

import {
  type LiveClientMessage,
  type LiveServerEvent,
  liveSessionPayload,
  liveSessionUpdate,
  parseLiveServerEvent,
} from "./protocol.ts";

const CODEX_SIGNALING_URL = "https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas";
/** The Codex client version omp 19.4.0 pins (`CODEX_CLIENT_VERSION`). */
const CODEX_CLIENT_VERSION = "0.172.0";
const LIVE_ORIGINATOR = "Codex Desktop";
const CALL_ID = /^rtc_[\w-]+$/;
const MAX_ERROR_BODY = 2_048;

/** How long opening a call may take, in ms: its signaling request, then its sideband's connection. */
export interface LiveTimeouts {
  /** The signaling request (the offer out, the SDP answer back); 30 s by default. */
  signalingMs: number;
  /** The sideband WebSocket's connection; 15 s by default. */
  sidebandMs: number;
}

export const DEFAULT_LIVE_TIMEOUTS: LiveTimeouts = { signalingMs: 30_000, sidebandMs: 15_000 };

/** Why opening fails when the call stopped meanwhile. */
export const STOPPED_WHILE_CONNECTING = "the live session stopped while connecting";

/** A custom realtime server replacing Codex. */
export interface LiveEndpoint {
  baseUrl: string;
  apiKey?: string;
}

/** The stand-in endpoint of the environment (`OMFP_LIVE_ENDPOINT`, `OMFP_LIVE_API_KEY`), if any. */
export function environmentEndpoint(): LiveEndpoint | undefined {
  const baseUrl = process.env.OMFP_LIVE_ENDPOINT?.trim();
  if (baseUrl === undefined || baseUrl === "") return undefined;
  const apiKey = process.env.OMFP_LIVE_API_KEY?.trim();
  return apiKey === undefined || apiKey === "" ? { baseUrl } : { baseUrl, apiKey };
}

/** What a call needs to open. */
export interface LiveTransportOptions {
  sdpOffer: string;
  instructions: string;
  voice: string;
  /** Codex session headers: the thread's session for a cold call, an unrelated ID for a preparation. */
  sessionId: string;
  /** A custom endpoint; without one, Codex with `codexAccess`. */
  endpoint: LiveEndpoint | undefined;
  /** The `openai-codex` access token, fresh; called only for Codex. */
  codexAccess(): Promise<string>;
  timeouts: LiveTimeouts;
  /** Aborted when the call stops: opening gives up, its requests cancelled. */
  signal: AbortSignal;
}

interface LiveTransportListener {
  onEvent(event: LiveServerEvent): void;
  /** The sideband failed or closed while the call was open. */
  onFailure(message: string): void;
}

/** An open call: the SDP answer for the window, and the sideband. */
export class LiveTransport {
  #socket: WebSocket | undefined;
  #listener: LiveTransportListener | undefined;

  private constructor(readonly sdpAnswer: string) {}

  /** Signals the offer and opens the sideband; the call is open once this resolves. */
  static async open(options: LiveTransportOptions): Promise<LiveTransport> {
    const signaled =
      options.endpoint === undefined ? await signalCodex(options) : await signalEndpoint(options, options.endpoint);
    const transport = new LiveTransport(signaled.answer);
    try {
      await transport.#openSideband(signaled.sidebandUrl, signaled.headers, options);
      if (options.signal.aborted) throw new Error(STOPPED_WHILE_CONNECTING);
      if (!transport.ready) throw new Error("the live sideband closed while connecting");
      if (options.endpoint !== undefined) transport.send(liveSessionUpdate(options.instructions, options.voice));
      return transport;
    } catch (error) {
      transport.stop();
      throw error;
    }
  }

  get ready(): boolean {
    return this.#socket?.readyState === WebSocket.OPEN;
  }

  /** Give a new owner the live stream. Events are never replayed to it. */
  listen(listener: LiveTransportListener): void {
    this.#listener = listener;
  }

  /** Sends one message on the sideband; fails when it is not open. */
  send(message: LiveClientMessage): void {
    const socket = this.#socket;
    if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw new Error("the live sideband is not open");
    socket.send(JSON.stringify(message));
  }

  /** Ends the provider session if possible, then closes the sideband. Safe to call again. */
  stop(): void {
    if (this.ready) {
      try {
        this.send({ type: "session.close" });
      } catch {
        // The socket might have closed meanwhile.
      }
    }
    this.close();
  }

  /** Closes the sideband (the call ends with it). Safe to call again. */
  close(): void {
    this.#listener = undefined;
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket !== undefined && socket.readyState <= WebSocket.OPEN) socket.close(1000, "done");
  }

  async #openSideband(
    url: string,
    headers: Record<string, string>,
    { signal, timeouts }: LiveTransportOptions,
  ): Promise<void> {
    if (signal.aborted) throw new Error(STOPPED_WHILE_CONNECTING);
    // Bun's WebSocket takes request headers.
    const socket = new WebSocket(url, { headers } as unknown as string[]);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    let opened = false;
    const give = (reason: string, why: string) => {
      socket.close(1000, reason);
      reject(new Error(why));
    };
    const timeout = setTimeout(
      () => give("connect timeout", `the live sideband connection timed out after ${timeouts.sidebandMs} ms`),
      timeouts.sidebandMs,
    );
    const stopped = () => give("stopped", STOPPED_WHILE_CONNECTING);
    signal.addEventListener("abort", stopped, { once: true });
    socket.onopen = () => {
      opened = true;
      clearTimeout(timeout);
      this.#socket = socket;
      resolve();
    };
    socket.onmessage = (event: MessageEvent<unknown>) => {
      if (typeof event.data !== "string") return;
      const parsed = parseLiveServerEvent(event.data);
      if (parsed !== undefined) this.#listener?.onEvent(parsed);
    };
    socket.onclose = (event) => {
      clearTimeout(timeout);
      if (!opened) {
        reject(new Error(`the live sideband closed before connecting (${event.code})`));
        return;
      }
      this.#socket = undefined;
      this.#listener?.onFailure(`the live sideband closed (${event.code})${event.reason ? `: ${event.reason}` : ""}`);
    };
    try {
      await promise;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", stopped);
    }
  }
}

interface Signaled {
  answer: string;
  sidebandUrl: string;
  headers: Record<string, string>;
}

/** The account id of a ChatGPT access token (its JWT claim), if it has one. */
function codexAccountId(token: string): string | undefined {
  const payload = token.split(".")[1];
  if (payload === undefined) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof claims !== "object" || claims === null || !("https://api.openai.com/auth" in claims)) return undefined;
    const auth = claims["https://api.openai.com/auth"];
    if (typeof auth !== "object" || auth === null || !("chatgpt_account_id" in auth)) return undefined;
    return typeof auth.chatgpt_account_id === "string" ? auth.chatgpt_account_id : undefined;
  } catch {
    return undefined;
  }
}

async function signalCodex(options: LiveTransportOptions): Promise<Signaled> {
  const token = await options.codexAccess();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "OpenAI-Alpha": "quicksilver=v2",
    "User-Agent": `Codex Desktop/${CODEX_CLIENT_VERSION}`,
    "x-session-id": crypto.randomUUID(),
    originator: LIVE_ORIGINATOR,
    version: CODEX_CLIENT_VERSION,
    "session-id": options.sessionId,
    "thread-id": options.sessionId,
  };
  const accountId = codexAccountId(token);
  if (accountId !== undefined) headers["chatgpt-account-id"] = accountId;
  const { response, answer } = await signalingRequest(options, CODEX_SIGNALING_URL, {
    method: "POST",
    headers: { ...headers, Accept: "*/*", "Content-Type": "application/json" },
    body: JSON.stringify({ sdp: options.sdpOffer, session: liveSessionPayload(options.instructions, options.voice) }),
  });
  if (!response.ok) throw new Error(`Codex live signaling failed (${response.status}): ${errorBody(answer, response)}`);
  if (answer.trim() === "") throw new Error("Codex live signaling returned an empty SDP answer");
  const callId = response.headers
    .get("location")
    ?.split("?", 1)[0]
    ?.split("/")
    .find((segment) => CALL_ID.test(segment));
  if (callId === undefined) throw new Error("Codex live signaling returned no valid call ID");
  return { answer, sidebandUrl: `wss://api.openai.com/v1/live/${encodeURIComponent(callId)}`, headers };
}

/**
 * The signaling request `init` to `url` and its body, given up when the call stops (`options.signal`) or after
 * `options.timeouts.signalingMs`.
 */
async function signalingRequest(
  options: LiveTransportOptions,
  url: string | URL,
  init: RequestInit,
): Promise<{ response: Response; answer: string }> {
  const { signal, timeouts } = options;
  try {
    const response = await fetch(url, {
      ...init,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeouts.signalingMs)]),
    });
    return { response, answer: await response.text() };
  } catch (error) {
    if (signal.aborted) throw new Error(STOPPED_WHILE_CONNECTING);
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new Error(`live signaling timed out after ${timeouts.signalingMs} ms`);
    }
    throw error;
  }
}

/** `{base}/<path>`, keeping the base's query. */
function endpointUrl(baseUrl: string, path: string): URL {
  const url = new URL(baseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/${path}`;
  return url;
}

async function signalEndpoint(options: LiveTransportOptions, endpoint: LiveEndpoint): Promise<Signaled> {
  const headers: Record<string, string> =
    endpoint.apiKey === undefined ? {} : { Authorization: `Bearer ${endpoint.apiKey}` };
  const { response, answer } = await signalingRequest(options, endpointUrl(endpoint.baseUrl, "realtime/calls"), {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/sdp" },
    body: options.sdpOffer,
    redirect: "error",
  });
  if (!response.ok) {
    throw new Error(`Live endpoint signaling failed (${response.status}): ${errorBody(answer, response)}`);
  }
  if (answer.trim() === "") throw new Error("Live endpoint signaling returned an empty SDP answer");
  const segment = response.headers
    .get("location")
    ?.split(/[?#]/, 1)[0]
    ?.split("/")
    .filter((part) => part !== "")
    .at(-1);
  if (segment === undefined) throw new Error("Live endpoint signaling returned no call ID in Location");
  const sideband = endpointUrl(endpoint.baseUrl, "realtime");
  sideband.protocol = sideband.protocol === "https:" ? "wss:" : "ws:";
  sideband.searchParams.set("call_id", decodeURIComponent(segment));
  return { answer, sidebandUrl: sideband.toString(), headers };
}

function errorBody(body: string, response: Response): string {
  const normalized = body.trim().replaceAll(/\s+/g, " ");
  if (normalized === "") return response.statusText || "empty response body";
  return normalized.length <= MAX_ERROR_BODY ? normalized : `${normalized.slice(0, MAX_ERROR_BODY)}…`;
}
