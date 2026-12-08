/**
 * Live voice (DMN-100..DMN-105, DMN-118, DMN-946, DMN-947, DMN-1230, DMN-1602): a talk with the voice of Codex realtime that
 * hands the user's requests to a thread's agent. It runs in the user host (`inject: ["auth"]`): daemon-wide, with
 * omfp's `openai-codex` login (`ctx.auth.token`). Windows reach it with `user.call` and load its window module
 * (`window/index.tsx`: the mic button, the live panel, `:live`, `:mute`, `:voice`) through `ctx.window.load`.
 *
 * - `live.connect { threadId, sdpOffer }` relays a window's WebRTC offer to the realtime endpoint and answers its SDP
 *   answer with the context the window appends (`context.ts`); the plugin then holds the call's sideband
 *   (`call.ts`), following the thread (`ctx.threads.follow`) to turn the voice's delegations into prompts or steers
 *   and the agent's answers into the voice's context. One call per thread, owned by the window that opened it
 *   (`caller.window`).
 * - `live.prepare { threadId, sdpOffer, preparationId }` opens one sideband daemon-wide with neutral instructions,
 *   unrelated provider IDs, and a two-minute lifetime. It follows no thread. The same window may `live.activate`
 *   with the exact preparation ID and original thread ID (or an actual thread ID if prepared with `null` for a draft),
 *   or `live.discard` with the original parameters' IDs to free it. `live.prewarm.available` reports whether
 *   preparation is enabled.
 * - `live.stop { threadId }`, the owner window closing (`window/closed`), the thread stopping, being archived or
 *   deleted (`thread/stopped`), the daemon stopping (`daemon/stopping`) or the plugin's disposal end it; a
 *   `live.connect` still on its way gives up (its requests cancelled) and frees the thread for the next one at once;
 *   `live.mute { threadId, muted }` sets its `muted` phase.
 * - `live.state { threadId }` answers the thread's {@link LiveThread}; every change of it goes to the windows showing
 *   the thread as the `live` signal (`ctx.threads.signal`).
 * - `live.voice { voice? }` answers the voice of the next calls, and sets it until the daemon restarts (`:voice`).
 *
 * Options: `voice` (default `sol`), `endpoint`, a stand-in realtime endpoint instead of Codex (default
 * `OMFP_LIVE_ENDPOINT`, see `transport.ts`), and `timeouts` of opening a call (signaling 30 s, sideband 15 s);
 * `live: false` leaves it all out, the mic button included.
 */

import { fileURLToPath } from "node:url";
import type { ThreadEvent } from "@omfp/core";
import { type Context, type FollowedThreadHandle, RpcFailure } from "@omfp/daemon/workspace";
import type { Empty } from "@omfp/protocol";
import { LiveCall, liveErrorMessage, NO_CODEX_LOGIN } from "./call.ts";
import { type About, liveIdentity, liveInstructions, windowContext } from "./context.ts";
import { liveSessionUpdate } from "./protocol.ts";
import {
  DEFAULT_LIVE_TIMEOUTS,
  environmentEndpoint,
  type LiveEndpoint,
  type LiveTimeouts,
  LiveTransport,
  STOPPED_WHILE_CONNECTING,
} from "./transport.ts";
import type { LiveConnected, LiveOwner, LiveThread } from "./types.ts";
import { LIVE_SIGNAL, LIVE_VOICES, type LiveVoice } from "./window/names.ts";

/** What `live` takes. */
export interface LiveOptions {
  /** The realtime voice of the calls (one of {@link LIVE_VOICES}); default `sol`. */
  voice?: LiveVoice;
  /** A stand-in realtime endpoint instead of Codex; default `OMFP_LIVE_ENDPOINT`'s, else Codex. */
  endpoint?: LiveEndpoint;
  /** How long opening a call may take, in ms; signaling 30 s and sideband 15 s by default. */
  timeouts?: Partial<LiveTimeouts>;
  /** Allows windows to prepare live calls; off by default. */
  prewarm?: boolean;
  /** @deprecated Use `prewarm`, which takes precedence. */
  prewarmPilot?: boolean;
}

const DEFAULT_VOICE: LiveVoice = "sol";
const PREPARATION_MS = 120_000;
const PREPARATION_INSTRUCTIONS = "Wait for the user to speak. Do not speak or delegate before they do.";

interface OpeningCall {
  owner: LiveOwner;
  stopped: boolean;
}

interface PreparedCall {
  threadId: string | null;
  id: string;
  owner: LiveOwner;
  voice: LiveVoice;
  opening: AbortController;
  deadline: number;
  timer: Timer;
  transport?: LiveTransport;
  activation?: { threadId: string; opening: OpeningCall };
}

/** The window module: the mic, the panel and the commands. */
const WINDOW_MODULE = fileURLToPath(new URL("./window/index.tsx", import.meta.url));

type ThreadParams<T> = { threadId: T; [key: string]: unknown };

function voiceOf(value: unknown, label: string): LiveVoice {
  const voice = LIVE_VOICES.find((known) => known === value);
  if (voice === undefined) {
    throw new RpcFailure("bad_request", `${label}: the voice must be one of ${LIVE_VOICES.join(", ")}`);
  }
  return voice;
}

/** `params` as an object with a string `threadId` (or `null` for draft operations); `bad_request` otherwise. */
function threadParams(method: string, params: unknown): ThreadParams<string>;
function threadParams(method: string, params: unknown, nullable: true): ThreadParams<string | null>;
function threadParams(method: string, params: unknown, nullable = false): ThreadParams<string | null> {
  if (typeof params === "object" && params !== null && "threadId" in params) {
    const { threadId } = params;
    if (typeof threadId === "string" || (nullable && threadId === null)) return { ...params, threadId };
  }
  throw new RpcFailure("bad_request", `${method}: \`threadId\` must be a string${nullable ? " or null" : ""}`);
}

function nonEmptyParam(method: string, name: string, value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new RpcFailure("bad_request", `${method}: \`${name}\` must be a non-empty string`);
  }
  return value;
}

function windowOwner(caller: { client: string; window: number | null }): LiveOwner {
  if (caller.window === null) throw new RpcFailure("bad_request", "live voice is opened by a window");
  return { client: caller.client, window: caller.window };
}

export function live(ctx: Context, options: LiveOptions = {}): void {
  let voice = options.voice === undefined ? DEFAULT_VOICE : voiceOf(options.voice, "live");
  const endpoint = options.endpoint ?? environmentEndpoint();
  const timeouts: LiveTimeouts = { ...DEFAULT_LIVE_TIMEOUTS, ...options.timeouts };
  const prewarm = options.prewarm ?? options.prewarmPilot ?? false;
  const calls = new Map<string, LiveCall>();
  /**
   * Threads whose `live.connect` or `live.activate` is on its way: the slot is taken before anything is awaited,
   * and `stopped` once stopping gave it up.
   */
  const connecting = new Map<string, OpeningCall>();
  let prepared: PreparedCall | undefined;
  const errors = new Map<string, string>();
  const view = (threadId: string): LiveThread => ({
    session: calls.get(threadId)?.session ?? null,
    error: errors.get(threadId) ?? null,
  });
  const signal = (threadId: string) => {
    ctx.threads.signal(threadId, LIVE_SIGNAL, view(threadId)).catch(() => {
      // The thread went meanwhile: nobody shows it.
    });
  };
  const codexAccess = async () => {
    const token = await ctx.auth.token("openai-codex");
    if (token === undefined) throw new Error(NO_CODEX_LOGIN);
    return token;
  };
  /** Relinquish this exact slot, without touching any later preparation. */
  const release = (candidate: PreparedCall): boolean => {
    if (prepared !== candidate) return false;
    prepared = undefined;
    clearTimeout(candidate.timer);
    return true;
  };
  const discard = (candidate: PreparedCall) => {
    if (!release(candidate)) return;
    const activation = candidate.activation;
    if (activation !== undefined && connecting.get(activation.threadId) === activation.opening) {
      activation.opening.stopped = true;
      connecting.delete(activation.threadId);
    }
    candidate.opening.abort();
    candidate.transport?.stop();
  };
  const currentPreparation = () => {
    if (prepared !== undefined && performance.now() >= prepared.deadline) discard(prepared);
    return prepared;
  };
  const ownedPreparation = (method: string, preparationId: unknown, owner: LiveOwner) => {
    const id = nonEmptyParam(method, "preparationId", preparationId);
    const current = currentPreparation();
    return current?.id === id && current.owner.window === owner.window ? current : undefined;
  };
  const checkNoCall = (threadId: string) => {
    const owner = calls.get(threadId)?.owner ?? connecting.get(threadId)?.owner;
    if (owner !== undefined)
      throw new RpcFailure("conflict", `a live session is already running on this thread (${owner.client})`);
  };
  /** Ends the thread's call and any preparation tied to it: the thread is free again at once. */
  const stop = (threadId: string) => {
    if (prepared?.threadId === threadId || prepared?.activation?.threadId === threadId) discard(prepared);
    const opening = connecting.get(threadId);
    if (opening !== undefined) {
      opening.stopped = true;
      connecting.delete(threadId);
    }
    calls.get(threadId)?.stop();
  };
  const stopAll = () => {
    if (prepared !== undefined) discard(prepared);
    for (const threadId of new Set([...calls.keys(), ...connecting.keys()])) stop(threadId);
  };

  ctx.window.load(WINDOW_MODULE);

  /** The fresh thread snapshot and a live call share one follow and one owner. No await separates the final
   * ownership check from installing the call and opening/adopting its sideband. */
  async function attach<T>(
    threadId: string,
    owner: LiveOwner,
    current: () => boolean,
    start: (call: LiveCall, about: About, follow: FollowedThreadHandle) => T,
  ): Promise<Awaited<T>> {
    let call: LiveCall | undefined;
    let follow: FollowedThreadHandle | undefined;
    try {
      const checkCurrent = () => {
        if (!current()) throw new RpcFailure("omp_error", liveErrorMessage(STOPPED_WHILE_CONNECTING));
      };
      const { workspaces } = await ctx.call("workspaces.list", {});
      checkCurrent();
      const earlyEvents: ThreadEvent[] = [];
      follow = await ctx.threads.follow(threadId, (event) => {
        if (call !== undefined) call.threadEvent(event);
        else earlyEvents.push(event);
      });
      checkCurrent();
      const workspaceId = follow.summary.workspaceId;
      const workspace = workspaces.find((candidate) => candidate.id === workspaceId);
      const about = {
        workspace: workspace?.name ?? "",
        folder: workspace?.path ?? "",
        folders: workspace?.folders.map((folder) => folder.name) ?? [],
      };
      const stopFollowing = follow.stop;
      call = new LiveCall(threadId, owner, follow.state, {
        prompt: (text, steer) =>
          ctx.call("thread.prompt", { threadId, text, ...(steer ? { behavior: "steer" as const } : {}) }),
        changed: () => signal(threadId),
        ended: (error) => {
          void stopFollowing();
          if (calls.get(threadId) !== call) return;
          calls.delete(threadId);
          if (error === undefined) errors.delete(threadId);
          else errors.set(threadId, error);
          signal(threadId);
        },
      });
      calls.set(threadId, call);
      errors.delete(threadId);
      for (const event of earlyEvents) call.threadEvent(event);
      checkCurrent();
      if (calls.get(threadId) !== call) throw new RpcFailure("omp_error", liveErrorMessage(STOPPED_WHILE_CONNECTING));
      return await start(call, about, follow);
    } catch (error) {
      if (call === undefined) await follow?.stop();
      else call.stop();
      if (error instanceof RpcFailure) throw error;
      const code = call === undefined && current() ? "internal" : "omp_error";
      throw new RpcFailure(code, error instanceof Error ? error.message : String(error));
    }
  }

  ctx.methods.define("live.connect", async (raw, caller): Promise<LiveConnected> => {
    const params = threadParams("live.connect", raw);
    const { threadId } = params;
    const sdpOffer = nonEmptyParam("live.connect", "sdpOffer", params.sdpOffer);
    const owner = windowOwner(caller);
    checkNoCall(threadId);
    if (prepared?.threadId === threadId) discard(prepared);
    const opening = { owner, stopped: false };
    connecting.set(threadId, opening);
    const selectedVoice = voice;
    try {
      return await attach(
        threadId,
        owner,
        () => !opening.stopped,
        async (call, about, { state, summary }) => {
          signal(threadId);
          const sdpAnswer = await call.open({
            sdpOffer,
            voice: selectedVoice,
            instructions: liveInstructions(about, summary.title, state),
            sessionId: state.session?.session_id ?? threadId,
            endpoint,
            codexAccess,
            timeouts,
          });
          return { sdpAnswer, voice: selectedVoice, context: windowContext(liveIdentity(about, state)) };
        },
      );
    } finally {
      if (connecting.get(threadId) === opening) connecting.delete(threadId);
    }
  });

  ctx.methods.define("live.prewarm.available", () => ({ enabled: prewarm }));

  ctx.methods.define("live.prepare", async (raw, caller): Promise<{ sdpAnswer: string }> => {
    if (!prewarm) throw new RpcFailure("conflict", "live preparation is disabled");
    const { threadId, sdpOffer, preparationId } = threadParams("live.prepare", raw, true);
    const id = nonEmptyParam("live.prepare", "preparationId", preparationId);
    const offer = nonEmptyParam("live.prepare", "sdpOffer", sdpOffer);
    const owner = windowOwner(caller);
    if (threadId !== null) checkNoCall(threadId);
    if (currentPreparation() !== undefined) throw new RpcFailure("conflict", "a live preparation already exists");
    const candidate: PreparedCall = {
      threadId,
      id,
      owner,
      voice,
      opening: new AbortController(),
      deadline: performance.now() + PREPARATION_MS,
      timer: setTimeout(() => discard(candidate), PREPARATION_MS),
    };
    prepared = candidate;
    try {
      const transport = await LiveTransport.open({
        sdpOffer: offer,
        voice: candidate.voice,
        instructions: PREPARATION_INSTRUCTIONS,
        sessionId: crypto.randomUUID(),
        endpoint,
        codexAccess,
        timeouts,
        signal: candidate.opening.signal,
      });
      candidate.transport = transport;
      if (currentPreparation() !== candidate || !transport.ready) {
        transport.stop();
        throw new Error(STOPPED_WHILE_CONNECTING);
      }
      transport.listen({
        onEvent: (event) => {
          if (event.type === "error") discard(candidate);
        },
        onFailure: () => discard(candidate),
      });
      return { sdpAnswer: transport.sdpAnswer };
    } catch (error) {
      discard(candidate);
      throw new RpcFailure("omp_error", liveErrorMessage(error instanceof Error ? error.message : String(error)));
    }
  });

  ctx.methods.define("live.activate", async (raw, caller): Promise<{ context: string[] }> => {
    const { threadId, preparationId } = threadParams("live.activate", raw);
    const candidate = ownedPreparation("live.activate", preparationId, windowOwner(caller));
    const transport = candidate?.transport;
    if (
      candidate === undefined ||
      (candidate.threadId !== null && candidate.threadId !== threadId) ||
      transport === undefined ||
      !transport.ready ||
      candidate.activation !== undefined
    ) {
      throw new RpcFailure("conflict", "no matching live preparation is ready");
    }
    checkNoCall(threadId);
    const opening = { owner: candidate.owner, stopped: false };
    candidate.activation = { threadId, opening };
    connecting.set(threadId, opening);
    try {
      return await attach(
        threadId,
        opening.owner,
        () => !opening.stopped && currentPreparation() === candidate && transport.ready,
        (call, about, { state, summary }) => {
          const context = windowContext(liveIdentity(about, state));
          // Codex gets silent setup via the window; a stand-in endpoint gets its usual sideband instructions.
          if (endpoint !== undefined)
            transport.send(liveSessionUpdate(liveInstructions(about, summary.title, state), candidate.voice));
          release(candidate);
          call.adopt(transport);
          return { context };
        },
      );
    } finally {
      if (connecting.get(threadId) === opening) connecting.delete(threadId);
      // An unsuccessful activation frees the slot, but a successful transfer is no longer ours to close.
      discard(candidate);
    }
  });

  ctx.methods.define("live.discard", (raw, caller): Empty => {
    const { threadId, preparationId } = threadParams("live.discard", raw, true);
    const candidate = ownedPreparation("live.discard", preparationId, windowOwner(caller));
    if (candidate?.threadId === threadId) discard(candidate);
    return {};
  });

  ctx.methods.define("live.stop", (raw): Empty => {
    stop(threadParams("live.stop", raw).threadId);
    return {};
  });

  ctx.methods.define("live.mute", (raw): { muted: boolean } => {
    const { threadId, muted } = threadParams("live.mute", raw);
    if (typeof muted !== "boolean") throw new RpcFailure("bad_request", "live.mute: `muted` must be a boolean");
    const call = calls.get(threadId);
    if (call === undefined) throw new RpcFailure("conflict", "no live session is active on this thread");
    call.mute(muted);
    return { muted: call.muted };
  });

  ctx.methods.define("live.state", (raw): LiveThread => view(threadParams("live.state", raw).threadId));

  ctx.methods.define("live.voice", (raw): { voice: LiveVoice } => {
    const requested = typeof raw === "object" && raw !== null && "voice" in raw ? raw.voice : undefined;
    if (requested !== undefined && requested !== null) {
      voice = voiceOf(requested, "live.voice");
      if (prepared !== undefined && prepared.voice !== voice) discard(prepared);
    }
    return { voice };
  });

  ctx.on("window/closed", (windowId) => {
    const owned = [...calls.values()].filter((call) => call.owner.window === windowId).map((call) => call.threadId);
    for (const [threadId, opening] of connecting) if (opening.owner.window === windowId) owned.push(threadId);
    if (prepared?.owner.window === windowId) discard(prepared);
    for (const threadId of new Set(owned)) stop(threadId);
  });
  ctx.on("thread/stopped", stop);
  ctx.on("daemon/stopping", stopAll);
  ctx.effect(() => stopAll, "live calls");
}
