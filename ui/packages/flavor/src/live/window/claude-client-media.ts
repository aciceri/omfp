/** Claude media adapter for the live window (UI-1300, UI-1302, UI-1306, UI-1307, UI-1312–UI-1313): owner-scoped Dictate, playback, barge-in and cues. */

import { callUser, daemonMessage, type OmfpHost } from "omfp/sdk";
import type { LivePhase } from "../types.ts";
import { openClaudeMedia } from "./claude-media.ts";
import type { LiveMedia, LivePlaybackProgress } from "./media.ts";

const PLAYBACK_POLL_MS = 100;
const PLAYBACK_PROGRESS_MS = 100;

type PlaybackEvent = { type: "audio"; audio: string; turn?: number } | { type: "end"; turn?: number };

/** An in-memory DevTools opt-in for this renderer; never emit payloads, identifiers, or error messages. */
function bargeDebug(marker: "barge-detected" | "playback-stopped" | "dictation-ready") {
  const scope = globalThis as typeof globalThis & { __omfpClaudeVoiceDiagnostics?: boolean };
  if (scope.__omfpClaudeVoiceDiagnostics === true) console.debug("[omfp Claude voice]", marker);
}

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
    async open({ signal, onReady, onError, onPlayback }) {
      const media = await open({ signal, onError });
      let closed = false;
      let capture = false;
      let playbackGeneration = 0;
      let muted = false;
      let finishing: { revoked: boolean } | undefined;
      let playing = false;
      let acknowledging = false;
      let interrupting = false;
      let awaitingDictation = false;
      let dictationReady = false;
      let phase: LivePhase | null = null;
      let voiceAction: number | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let progressTimer: ReturnType<typeof setInterval> | undefined;
      let playbackTurn: number | undefined;
      let finish: (() => Promise<void>) | undefined;
      let interrupt: (() => void) | undefined;
      const active = () => !closed && !signal.aborted;
      const canCue = () => active() && phase !== null && phase !== "muted" && phase !== "error" && !muted;
      const canCapture = () =>
        canCue() && !interrupting && dictationReady && phase !== "speaking" && !playing && !acknowledging;
      const updateCapture = () => {
        const eligible = canCapture();
        if (finishing && !finishing.revoked && !eligible) {
          finishing.revoked = true;
          media.setCaptureEnabled(false);
        }
        const enabled = eligible && !finishing;
        media.setBargeIn(canCue() && !finishing && !interrupting && playing ? interrupt : undefined);
        if (enabled !== capture) {
          capture = enabled;
          if (enabled && awaitingDictation) {
            awaitingDictation = false;
            bargeDebug("dictation-ready");
          }
          media.setCaptureEnabled(enabled);
          if (enabled) media.playCue("ready");
        }
      };
      const sampleProgress = () => media.playbackProgress() ?? { elapsedMs: 0 };
      const clearProgress = () => {
        clearInterval(progressTimer);
        progressTimer = undefined;
        const turn = playbackTurn;
        playbackTurn = undefined;
        return turn;
      };
      const trackProgress = (turn: number | undefined) => {
        // Older daemons can still play audio without identifying the transcript turn.
        if (playbackTurn !== undefined || turn === undefined || !Number.isSafeInteger(turn) || turn < 0) return;
        playbackTurn = turn;
        progressTimer = setInterval(() => {
          if (active() && playbackTurn === turn) onPlayback(turn, { state: "playing", ...sampleProgress() });
        }, PLAYBACK_PROGRESS_MS);
        onPlayback(turn, { state: "playing", ...sampleProgress() });
      };
      const finishProgress = (progress: LivePlaybackProgress) => {
        const turn = clearProgress();
        if (turn !== undefined) onPlayback(turn, progress);
      };
      const fail = (error: unknown) => {
        if (active()) {
          media.discardBargeInAudio();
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
            if (active() && (capture || (finishing && !finishing.revoked && canCapture()))) {
              try {
                await callUser(host, "live.claude.audio", { ...target, audio });
              } catch (error) {
                // The media queue owns the generation: it drops queued audio on failure, and ignores stale
                // failures from an upload that already left the window before a capture transition.
                throw new Error(daemonMessage(error));
              }
            }
          });
          finish = async () => {
            if (!active() || !capture || finishing) return;
            const pending = { revoked: false };
            finishing = pending;
            capture = false;
            try {
              // Unlike mute or phase loss, stop recording without dropping audio already captured for this turn.
              const drained = await media.finishCapture();
              if (!drained || pending.revoked || !canCapture()) return;
              // Resume recording only once the daemon reports Dictate readiness again.
              dictationReady = false;
              await callUser(host, "live.claude.finish", target);
            } finally {
              finishing = undefined;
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
                  if (awaitingDictation) {
                    awaitingDictation = false;
                    media.discardBargeInAudio();
                  }
                  playing = true;
                  updateCapture();
                  media.playOpus(event.audio);
                  trackProgress(event.turn);
                } else {
                  if (playing) trackProgress(event.turn);
                  await media.finishPlayback();
                  if (!current()) return;
                  // Disarm before acknowledging: the daemon can start a different reply as soon as it sees the ack.
                  playing = false;
                  acknowledging = true;
                  updateCapture();
                  if (playbackTurn !== undefined) finishProgress({ state: "completed", ...sampleProgress() });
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
            bargeDebug("barge-detected");
            playbackGeneration++;
            interrupting = true;
            awaitingDictation = true;
            playing = false;
            dictationReady = false;
            clearTimeout(timer);
            updateCapture();
            // stopPlayback clears the scheduling clock: capture the exact last estimate before stopping, not
            // the previous UI tick or the queued duration. Do not mark the abandoned drain completed.
            const progress = playbackTurn === undefined ? undefined : sampleProgress();
            media.stopPlayback();
            bargeDebug("playback-stopped");
            if (progress) finishProgress({ state: "interrupted", ...progress });
            void (async () => {
              // A poll consumes packets on the daemon. Retire it before cancelling speech, so it cannot consume
              // the next reply; local sound and decoding have already stopped. Never wait for the old audio drain.
              if (pendingPoll) await pendingPoll.catch(() => undefined);
              if (!active()) return;
              // A notification received while retiring the old poll cannot prove readiness after cancellation.
              dictationReady = false;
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
          if (muted) {
            media.stopCues();
            awaitingDictation = false;
            media.discardBargeInAudio();
          }
          updateCapture();
        },
        setSession(session) {
          phase = session?.phase ?? null;
          dictationReady = session?.dictationReady === true;
          if (!canCue()) media.stopCues();
          if (!session || (phase === "muted" && !muted)) {
            awaitingDictation = false;
            media.discardBargeInAudio();
          }
          // The first owned snapshot is a baseline, not a notification. Never replay a counter we saw muted,
          // or rewind the baseline for an older or missing counter. A new link starts with a fresh baseline.
          const observed = session?.voiceAction;
          const next = observed !== undefined && Number.isSafeInteger(observed) && observed >= 0 ? observed : 0;
          if (session) {
            if (voiceAction !== undefined && next > voiceAction && canCue()) media.playCue("action");
            voiceAction = Math.max(voiceAction ?? 0, next);
          }
          updateCapture();
        },
        async finish() {
          await finish?.();
        },
        close() {
          if (!closed) {
            closed = true;
            clearTimeout(timer);
            clearProgress();
            updateCapture();
            media.close();
          }
        },
      };
    },
  };
}
