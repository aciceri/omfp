/**
 * Live voice view model (UI-180..UI-186, UI-1308, UI-1311): what the live panel and the mic button show for one thread, from the
 * thread's live voice as the plugin reports it (`live.state` and the `live` signal: {@link LiveThread}), the
 * thread's transcript, this window's own call ({@link LocalLive}) and this window's connection number. Pure.
 */

import type { ThreadState } from "@omfp/core";
import type { LiveActivity, LiveLine, LivePhase, LiveSession, LiveThread } from "../types.ts";
import type { LiveLineView, LiveStatus } from "./spectrum.tsx";

/** How the window can hold a call (UI-180, UI-188, UI-1300), or why it cannot. */
export type LiveSupport = "webrtc" | "audio" | "insecure" | "unsupported" | "audioUnsupported";

export function liveAvailable(support: LiveSupport): support is "webrtc" | "audio" {
  return support === "webrtc" || support === "audio";
}

/** What {@link liveSupport} looks at. */
export interface LiveEnvironment {
  /** `isSecureContext`: the browser gives the microphone only to localhost, 127.0.0.1 or HTTPS. */
  readonly secure: boolean;
  /** `RTCPeerConnection` and `navigator.mediaDevices.getUserMedia` exist. */
  readonly webrtc: boolean;
}

/** The window's live path (UI-188). */
export function liveSupport({ secure, webrtc }: LiveEnvironment): LiveSupport {
  if (webrtc && secure) {
    return "webrtc";
  }
  return webrtc ? "insecure" : "unsupported";
}

/** This window's own call (at most one): the browser half of `live.connect`. */
export type LocalLive =
  | { readonly kind: "idle" }
  /** Microphone, peer and offer, then `live.connect` until its answer is applied. The thread is `undefined` while
   * the draft thread's mic makes it (UI-023). */
  | { readonly kind: "starting"; readonly threadId: string | undefined }
  | {
      readonly kind: "running";
      readonly threadId: string;
      /** The peer reached `connected` (the voice's phase shows only from then on). */
      readonly connected: boolean;
      /** The remote voice is audible (UI-184). */
      readonly speaking: boolean;
      /** Muted: the local track is disabled (UI-183). */
      readonly muted: boolean;
    }
  /** The start failed before a call ran (microphone, peer, or the plugin's refusal), until dismissed. */
  | { readonly kind: "failed"; readonly threadId: string; readonly message: string };

export const IDLE: LocalLive = { kind: "idle" };

/** A thread without a call nor a failure. */
export const NO_LIVE: LiveThread = { session: null, error: null };

/** What the live panel shows. */
export type LivePanelView =
  | { readonly kind: "none" }
  /** This window's call: spectrum, keys. */
  | {
      readonly kind: "own";
      readonly status: LiveStatus;
      readonly activity?: LiveActivity;
      readonly lines: readonly LiveLineView[];
      readonly muted: boolean;
      /** A prompt typed in the chat since the call started, which the voice does not know (UI-199). */
      readonly behind: boolean;
    }
  /** Another window's call (UI-182): its state and an end button, no audio. */
  | {
      readonly kind: "elsewhere";
      readonly status: LiveStatus;
      readonly activity?: LiveActivity;
      readonly lines: readonly LiveLineView[];
      readonly client: string;
      readonly behind: boolean;
    }
  /** A failed start or a call that ended on an error (UI-186). */
  | { readonly kind: "error"; readonly message: string };

/** The mic button of the composer (UI-180). */
export type MicButton =
  | { readonly kind: "start" }
  /** A call runs on the thread (this window's or another's): pressing ends it. */
  | { readonly kind: "end" }
  /** This browser cannot hold a call: pressing only says why. */
  | { readonly kind: "unavailable"; readonly reason: Exclude<LiveSupport, "webrtc" | "audio"> };

/**
 * The latest line of each role, in the order they first appeared, from the user's first line on (UI-534): what the
 * voice said before is its unasked talk after the context appends, kept silent (UI-533).
 */
export function liveLines(transcript: readonly LiveLine[]): LiveLineView[] {
  const latest = new Map<LiveLine["role"], number>();
  const first = transcript.findIndex((line) => line.role === "user");
  transcript.forEach((line, index) => {
    if (first !== -1 && index >= first) {
      latest.set(line.role, index);
    }
  });
  return [...latest.values()]
    .sort((a, b) => a - b)
    .flatMap((index) => {
      const line = transcript[index];
      return line === undefined ? [] : [{ role: line.role, text: line.text }];
    });
}

/** Claude has no silenced preamble; keep every retained turn, including an assistant-first restored excerpt. */
function sessionLines(session: LiveSession): readonly LiveLineView[] {
  return session.backend === "claude" ? session.transcript : liveLines(session.transcript);
}

/**
 * The status of this window's call: `connecting` until the peer is connected (speech before that is lost),
 * then the voice's phase, `listening` turning into `speaking` while the remote voice is audible (UI-184).
 */
export function ownStatus(phase: LivePhase | null, connected: boolean, speaking: boolean): LiveStatus {
  if (!connected) {
    return "connecting";
  }
  const status = phase ?? "connecting";
  return status === "listening" && speaking ? "speaking" : status;
}

/**
 * Whether a prompt was typed in the chat since the Codex call started (UI-199): the voice got the thread's
 * conversation then (DMN-105) and nothing later but its own delegations' results. Claude has no separate context.
 */
export function liveBehind(live: LiveThread, transcript: ThreadState["transcript"]): boolean {
  const session = live.session;
  if (session === null || session.backend === "claude") {
    return false;
  }
  for (let index = session.context_end; index < transcript.length; index++) {
    const message = transcript[index]?.message;
    if (message?.role === "user" && message.synthetic !== true) {
      return true;
    }
  }
  return false;
}

/** The live panel of thread `threadId`; `connection` is this window's (`hello.connection`), `dismissed` the error the
 * user dismissed on this thread. */
export function livePanelView(
  threadId: string,
  live: LiveThread,
  transcript: ThreadState["transcript"],
  local: LocalLive,
  connection: number | undefined,
  dismissed: string | undefined,
): LivePanelView {
  const session = live.session;
  const mine = session !== null && session.owner.window === connection;
  const activity = session?.backend === "claude" ? session.activity : undefined;
  if (local.kind !== "idle" && local.threadId === threadId) {
    if (local.kind === "failed") {
      return { kind: "error", message: local.message };
    }
    const lines = mine ? sessionLines(session) : [];
    const behind = mine && liveBehind(live, transcript);
    if (local.kind === "starting") {
      return { kind: "own", status: "connecting", lines, muted: false, behind };
    }
    const status = ownStatus(mine ? session.phase : null, local.connected, local.speaking);
    return {
      kind: "own",
      status,
      ...(mine && local.connected && activity !== undefined ? { activity } : {}),
      lines,
      muted: local.muted,
      behind,
    };
  }
  if (session !== null) {
    // This window's call it no longer holds is ending (its end is on the way).
    return mine
      ? { kind: "none" }
      : {
          kind: "elsewhere",
          status: session.phase ?? "connecting",
          ...(activity === undefined ? {} : { activity }),
          lines: sessionLines(session),
          client: session.owner.client,
          behind: liveBehind(live, transcript),
        };
  }
  if (live.error !== null && live.error !== dismissed) {
    return { kind: "error", message: live.error };
  }
  return { kind: "none" };
}

/** The mic button of thread `threadId`. */
export function micButton(threadId: string, live: LiveThread, local: LocalLive, support: LiveSupport): MicButton {
  const ownHere = (local.kind === "starting" || local.kind === "running") && local.threadId === threadId;
  return ownHere || live.session !== null ? { kind: "end" } : availableMic(support);
}

/** The draft thread's mic button (UI-023): pressed while this window makes the thread to talk to (UI-180). */
export function draftMicButton(local: LocalLive, support: LiveSupport): MicButton {
  return local.kind === "starting" && local.threadId === undefined ? { kind: "end" } : availableMic(support);
}

/** A mic button with no call to end: it starts one, or says why it cannot (UI-180, UI-188). */
function availableMic(support: LiveSupport): MicButton {
  return liveAvailable(support) ? { kind: "start" } : { kind: "unavailable", reason: support };
}
