/** Claude media adapter for the live window (UI-1300, UI-1302): owner-scoped Dictate, playback and barge-in. */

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
      let captureGeneration = 0;
      let playbackGeneration = 0;
      let muted = false;
      let finishing = false;
      let playing = false;
      let acknowledging = false;
      let interrupting = false;
      let dictationReady = false;
      let phase: LivePhase | null = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let finish: (() => Promise<void>) | undefined;
      let interrupt: (() => void) | undefined;
      const active = () => !closed && !signal.aborted;
      const updateCapture = () => {
        const input = active() && phase !== null && phase !== "muted" && !muted && !finishing && !interrupting;
        const enabled = input && dictationReady && phase !== "speaking" && !playing && !acknowledging;
        if (enabled !== capture) {
          capture = enabled;
          captureGeneration++;
          media.setCaptureEnabled(enabled);
        }
        media.setBargeIn(input && playing ? interrupt : undefined);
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
              const generation = captureGeneration;
              try {
                await callUser(host, "live.claude.audio", { ...target, audio });
              } catch (error) {
                // A phase change or stop can discard an already in-flight frame.
                if (capture && generation === captureGeneration) {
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
            dictationReady = false;
            updateCapture();
            try {
              await callUser(host, "live.claude.finish", target);
            } finally {
              finishing = false;
              updateCapture();
            }
          };
          let pendingPoll: Promise<{ events: PlaybackEvent[] }> | undefined;
          const poll = async () => {
            const generation = playbackGeneration;
            const current = () => active() && generation === playbackGeneration;
            try {
              pendingPoll = callUser<{ events: PlaybackEvent[] }>(host, "live.claude.playback", target);
              const { events } = await pendingPoll.finally(() => {
                pendingPoll = undefined;
              });
              for (const event of events) {
                if (!current()) return;
                if (event.type === "audio") {
                  playing = true;
                  updateCapture();
                  media.playOpus(event.audio);
                } else {
                  await media.finishPlayback();
                  if (!current()) return;
                  // Disarm before acknowledging: the daemon can start a different reply as soon as it sees the ack.
                  playing = false;
                  acknowledging = true;
                  updateCapture();
                  await callUser(host, "live.claude.played", target);
                  acknowledging = false;
                  updateCapture();
                }
              }
              if (current()) {
                timer = setTimeout(() => void poll(), events.length === 0 ? PLAYBACK_POLL_MS : 0);
              }
            } catch (error) {
              if (current()) fail(error);
            }
          };
          interrupt = () => {
            if (!active() || muted || !playing || interrupting) return;
            playbackGeneration++;
            interrupting = true;
            playing = false;
            dictationReady = false;
            clearTimeout(timer);
            updateCapture();
            media.stopPlayback();
            void (async () => {
              // A poll consumes packets on the daemon. Retire it before cancelling speech, so it cannot consume
              // the next reply; local sound and decoding have already stopped. Never wait for the old audio drain.
              if (pendingPoll) await pendingPoll.catch(() => undefined);
              if (!active()) return;
              await callUser(host, "live.claude.interrupt", target);
              if (!active()) return;
              interrupting = false;
              updateCapture();
              void poll();
            })().catch(fail);
          };
          onReady();
          void poll();
        },
        setMuted(next) {
          // Resume uploads only after the daemon reports readiness again. The local-only detector may resume earlier.
          if (muted !== next) dictationReady = false;
          muted = next;
          updateCapture();
        },
        setSession(session) {
          phase = session?.phase ?? null;
          dictationReady = session?.dictationReady === true;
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
