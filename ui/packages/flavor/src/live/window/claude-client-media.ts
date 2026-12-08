/** Claude's half-duplex media adapter for the existing live window (UI-1300); it never negotiates a peer. */

import { callUser, daemonMessage, type OmfpHost } from "omfp/sdk";
import type { LivePhase } from "../types.ts";
import { openClaudeMedia } from "./claude-media.ts";
import type { LiveMedia } from "./media.ts";

const PLAYBACK_POLL_MS = 100;

type PlaybackEvent = { type: "audio"; audio: string } | { type: "end" };

function support() {
  if (!window.isSecureContext) {
    return "insecure";
  }
  return navigator.mediaDevices?.getUserMedia !== undefined &&
    typeof AudioContext === "function" &&
    typeof AudioDecoder === "function" &&
    typeof EncodedAudioChunk === "function"
    ? "audio"
    : "audioUnsupported";
}

/** Opener and platform checks are injected only by window tests; production uses the browser. */
export function claudeClientMedia(open = openClaudeMedia, available: LiveMedia["support"] = support): LiveMedia {
  return {
    support: available,
    now: () => performance.now(),
    async open({ signal, onReady, onError }) {
      const media = await open({ signal, onError });
      let closed = false;
      let capture = false;
      let muted = false;
      let finishing = false;
      let playing = false;
      let phase: LivePhase | null = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let finish: (() => Promise<void>) | undefined;
      const active = () => !closed && !signal.aborted;
      const updateCapture = () => {
        const enabled = active() && phase === "listening" && !muted && !finishing && !playing;
        if (enabled !== capture) {
          capture = enabled;
          media.setCaptureEnabled(enabled);
        }
      };
      const fail = (error: unknown) => {
        if (active()) {
          onError(new Error(daemonMessage(error)));
        }
      };
      media.setCaptureEnabled(false);
      return {
        source: media.source,
        async connect(host: OmfpHost, threadId: string) {
          const target = { threadId };
          await callUser(host, "live.claude.connect", target);
          if (!active()) {
            return;
          }
          media.setSink(async (audio) => {
            if (active() && capture) {
              try {
                await callUser(host, "live.claude.audio", { ...target, audio });
              } catch (error) {
                // A phase change or stop can discard an already in-flight frame.
                if (capture) {
                  fail(error);
                }
              }
            }
          });
          finish = async () => {
            if (!active() || !capture) {
              return;
            }
            finishing = true;
            updateCapture();
            try {
              await callUser(host, "live.claude.finish", target);
            } finally {
              finishing = false;
              updateCapture();
            }
          };
          const poll = async () => {
            try {
              const { events } = await callUser<{ events: PlaybackEvent[] }>(host, "live.claude.playback", target);
              for (const event of events) {
                if (!active()) {
                  return;
                }
                playing = true;
                updateCapture();
                if (event.type === "audio") {
                  await media.playOpus(event.audio);
                } else {
                  await media.finishPlayback();
                  if (!active()) {
                    return;
                  }
                  await callUser(host, "live.claude.played", target);
                  playing = false;
                  updateCapture();
                }
              }
              if (active()) {
                timer = setTimeout(() => void poll(), events.length === 0 ? PLAYBACK_POLL_MS : 0);
              }
            } catch (error) {
              fail(error);
            }
          };
          onReady();
          void poll();
        },
        setMuted(next) {
          if (muted !== next) phase = null;
          muted = next;
          updateCapture();
        },
        setPhase(next) {
          phase = next;
          updateCapture();
        },
        async finish() {
          await finish?.();
        },
        close() {
          if (!closed) {
            closed = true;
            clearTimeout(timer);
            updateCapture();
            media.close();
          }
        },
      };
    },
  };
}
