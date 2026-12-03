/**
 * Live voice (DMN-100..DMN-105, DMN-114, DMN-118, DMN-946, DMN-947, DMN-1230): a talk with the voice of Codex realtime that
 * hands the user's requests to a thread's agent. It runs in the user host (`inject: ["auth"]`): daemon-wide, with
 * omfp's `openai-codex` login (`ctx.auth.token`). Windows reach it with `user.call` and load its window module
 * (`window/index.tsx`: the mic button, the live panel, `:live`, `:mute`, `:voice`) through `ctx.window.load`.
 *
 * - `live.connect { threadId, sdpOffer }` relays a window's WebRTC offer to the realtime endpoint and answers its SDP
 *   answer with the context the window appends (`context.ts`); the plugin then holds the call's sideband
 *   (`call.ts`), following the thread (`ctx.threads.follow`) to turn the voice's delegations into prompts or steers
 *   and the agent's answers into the voice's context. One call per thread, owned by the window that opened it
 *   (`caller.window`).
 * - `live.stop { threadId }`, the owner window closing (`window/closed`), the thread stopping, being archived or
 *   deleted (`thread/stopped`), the daemon stopping (`daemon/stopping`) or the plugin's disposal end it; a
 *   `live.connect` still on its way gives up (its requests cancelled) and frees the thread for the next one at once;
 *   `live.mute { threadId, muted }` sets its `muted` phase.
 * - `live.state { threadId }` answers the thread's {@link LiveThread}; every change of it goes to the windows showing
 *   the thread as the `live` signal (`ctx.threads.signal`).
 * - `live.voice { voice? }` answers the voice of the next calls, and sets it until the daemon restarts (`:voice`).
 * - `live.mode { mode?, threadId? }` answers how the voice works (`relay` or `direct`, see `call.ts`): with `mode` it
 *   sets the mode of the next calls until the daemon restarts and switches the call of `threadId` at once, if one
 *   runs (`:live-mode`, the panel's Direct toggle); with only `threadId` it answers that call's mode.
 *
 * Options: `voice` (default `sol`), `mode` (default `relay`), `directNote`, the note a direct call appends to the
 * user's words, `progressMs`, a direct call's spoken cues while the agent works (at most one per that many ms; none by
 * default), `endpoint`, a stand-in realtime endpoint instead of Codex (default `OMFP_LIVE_ENDPOINT`, see
 * `transport.ts`), and `timeouts` of opening a call (signaling 30 s, sideband 15 s); `live: false` leaves it all out,
 * the mic button included.
 */

import { fileURLToPath } from "node:url";
import type { Empty } from "@omfp/protocol";
import { type Context, type FollowedThreadHandle, RpcFailure } from "../../../daemon/src/workspace/api.ts";
import { LiveCall, liveErrorMessage, NO_CODEX_LOGIN } from "./call.ts";
import { DEFAULT_DIRECT_NOTE, liveIdentity, liveInstructions, windowContext } from "./context.ts";
import {
  DEFAULT_LIVE_TIMEOUTS,
  environmentEndpoint,
  type LiveEndpoint,
  type LiveTimeouts,
  STOPPED_WHILE_CONNECTING,
} from "./transport.ts";
import type { LiveConnected, LiveThread } from "./types.ts";
import { LIVE_MODES, LIVE_SIGNAL, LIVE_VOICES, type LiveMode, type LiveVoice } from "./window/names.ts";

/** What `live` takes. */
export interface LiveOptions {
  /** The realtime voice of the calls (one of {@link LIVE_VOICES}); default `sol`. */
  voice?: LiveVoice;
  /** How the voice of the calls works (one of {@link LIVE_MODES}); default `relay`. */
  mode?: LiveMode;
  /** What a direct call appends to each message the user speaks; default {@link DEFAULT_DIRECT_NOTE}, `""` none. */
  directNote?: string;
  /** A direct call's spoken cue on the agent's tool starts, at most one per this many ms; none by default. */
  progressMs?: number;
  /** A stand-in realtime endpoint instead of Codex; default `OMFP_LIVE_ENDPOINT`'s, else Codex. */
  endpoint?: LiveEndpoint;
  /** How long opening a call may take, in ms; signaling 30 s and sideband 15 s by default. */
  timeouts?: Partial<LiveTimeouts>;
}

const DEFAULT_VOICE: LiveVoice = "sol";

/** The window module: the mic, the panel and the commands. */
const WINDOW_MODULE = fileURLToPath(new URL("./window/index.tsx", import.meta.url));

function voiceOf(value: unknown, label: string): LiveVoice {
  const voice = LIVE_VOICES.find((known) => known === value);
  if (voice === undefined) {
    throw new RpcFailure("bad_request", `${label}: the voice must be one of ${LIVE_VOICES.join(", ")}`);
  }
  return voice;
}

function modeOf(value: unknown, label: string): LiveMode {
  const mode = LIVE_MODES.find((known) => known === value);
  if (mode === undefined)
    throw new RpcFailure("bad_request", `${label}: the mode must be one of ${LIVE_MODES.join(", ")}`);
  return mode;
}

/** `params` as an object with a string `threadId`; `bad_request` otherwise. */
function threadParams(method: string, params: unknown): { threadId: string; [key: string]: unknown } {
  if (typeof params !== "object" || params === null || !("threadId" in params)) {
    throw new RpcFailure("bad_request", `${method}: \`threadId\` must be a string`);
  }
  const { threadId } = params;
  if (typeof threadId !== "string") throw new RpcFailure("bad_request", `${method}: \`threadId\` must be a string`);
  return { ...params, threadId };
}

export function live(ctx: Context, options: LiveOptions = {}): void {
  let voice = options.voice === undefined ? DEFAULT_VOICE : voiceOf(options.voice, "live");
  let mode: LiveMode = options.mode === undefined ? "relay" : modeOf(options.mode, "live");
  const directNote = options.directNote ?? DEFAULT_DIRECT_NOTE;
  const progressMs = options.progressMs;
  const endpoint = options.endpoint ?? environmentEndpoint();
  const timeouts: LiveTimeouts = { ...DEFAULT_LIVE_TIMEOUTS, ...options.timeouts };
  const calls = new Map<string, LiveCall>();
  /**
   * Threads whose `live.connect` is on its way, by the window connecting: the slot is taken before anything is
   * awaited, and `stopped` once stopping gave it up.
   */
  const connecting = new Map<string, { window: number; stopped: boolean }>();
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
  /** Ends the thread's call, or gives up its `live.connect` still on its way: the thread is free again at once. */
  const stop = (threadId: string) => {
    const opening = connecting.get(threadId);
    if (opening !== undefined) {
      opening.stopped = true;
      connecting.delete(threadId);
    }
    calls.get(threadId)?.stop();
  };
  const stopAll = () => {
    for (const threadId of new Set([...calls.keys(), ...connecting.keys()])) stop(threadId);
  };

  ctx.window.load(WINDOW_MODULE);

  ctx.methods.define("live.connect", async (raw, caller): Promise<LiveConnected> => {
    const params = threadParams("live.connect", raw);
    const { threadId, sdpOffer } = params;
    if (typeof sdpOffer !== "string" || sdpOffer.trim() === "") {
      throw new RpcFailure("bad_request", "live.connect: `sdpOffer` must be a non-empty string");
    }
    if (caller.window === null) throw new RpcFailure("bad_request", "live voice is opened by a window");
    const running = calls.get(threadId);
    if (running !== undefined || connecting.has(threadId)) {
      const by = running === undefined ? "" : ` (${running.owner.client})`;
      throw new RpcFailure("conflict", `a live session is already running on this thread${by}`);
    }
    const opening = { window: caller.window, stopped: false };
    connecting.set(threadId, opening);
    let call: LiveCall | undefined;
    let follow: FollowedThreadHandle | undefined;
    try {
      follow = await ctx.threads.follow(threadId, (event) => call?.threadEvent(event));
      const { workspaces } = await ctx.call("workspaces.list", {});
      if (opening.stopped) throw new Error(liveErrorMessage(STOPPED_WHILE_CONNECTING));
      const workspace = workspaces.find((candidate) => candidate.id === follow?.summary.workspaceId);
      const about = {
        workspace: workspace?.name ?? "",
        folder: workspace?.path ?? "",
        folders: workspace?.folders.map((folder) => folder.name) ?? [],
      };
      const owner = { client: caller.client, window: caller.window };
      const stopFollowing = follow.stop;
      const { title } = follow.summary;
      const start = follow.state;
      call = new LiveCall(threadId, owner, follow.state, {
        sdpOffer,
        voice,
        mode,
        instructions: (as) => liveInstructions(about, title, start, as),
        context: (as) => windowContext(liveIdentity(about, start, as), as),
        directNote,
        progressMs,
        endpoint,
        codexAccess,
        timeouts,
        prompt: (text, steer) =>
          ctx.call("thread.prompt", { threadId, text, ...(steer ? { behavior: "steer" as const } : {}) }),
        changed: () => signal(threadId),
        ended: (error) => {
          if (calls.get(threadId) === call) calls.delete(threadId);
          if (error === undefined) errors.delete(threadId);
          else errors.set(threadId, error);
          void stopFollowing();
          signal(threadId);
        },
      });
      calls.set(threadId, call);
      errors.delete(threadId);
      signal(threadId);
      const state = follow.state;
      const sdpAnswer = await call.open(state.session?.session_id ?? threadId);
      return { sdpAnswer, voice, context: windowContext(liveIdentity(about, state, call.mode), call.mode) };
    } catch (error) {
      if (call === undefined) await follow?.stop();
      if (error instanceof RpcFailure) throw error;
      const code = call === undefined && !opening.stopped ? "internal" : "omp_error";
      throw new RpcFailure(code, error instanceof Error ? error.message : String(error));
    } finally {
      if (connecting.get(threadId) === opening) connecting.delete(threadId);
    }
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
    if (requested !== undefined && requested !== null) voice = voiceOf(requested, "live.voice");
    return { voice };
  });

  ctx.methods.define("live.mode", (raw): { mode: LiveMode } => {
    const params = typeof raw === "object" && raw !== null ? raw : {};
    const threadId = "threadId" in params ? params.threadId : undefined;
    if (threadId !== undefined && typeof threadId !== "string") {
      throw new RpcFailure("bad_request", "live.mode: `threadId` must be a string");
    }
    const call = threadId === undefined ? undefined : calls.get(threadId);
    const requested = "mode" in params ? params.mode : undefined;
    if (requested === undefined || requested === null) return { mode: call?.mode ?? mode };
    mode = modeOf(requested, "live.mode");
    call?.setMode(mode);
    return { mode };
  });

  ctx.on("window/closed", (windowId) => {
    const owned = [...calls.values()].filter((call) => call.owner.window === windowId).map((call) => call.threadId);
    for (const [threadId, opening] of connecting) if (opening.window === windowId) owned.push(threadId);
    for (const threadId of new Set(owned)) stop(threadId);
  });
  ctx.on("thread/stopped", stop);
  ctx.on("daemon/stopping", stopAll);
  ctx.effect(() => stopAll, "live calls");
}
