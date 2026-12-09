/**
 * The browser half of a live call (UI-531..UI-533, spike S-09): the microphone, a WebRTC peer whose offer the
 * plugin relays (`live.connect`), the remote voice through Web Audio, raised to a phone's speech level, and the
 * analysers the spectrum draws. Once the peer's data channel opens it appends the live instructions the plugin
 * returned as silent context (DMN-118), and keeps the voice silent until it answers the user (UI-533); a cue says when
 * the peer connected and the voice hears the user. While the window holds the microphone it keeps the screen
 * on (UI-531). {@link LiveMedia} is what the client uses; tests replace it.
 */

import { callUser, daemonMessage, errorMessage, type OmfpHost } from "omfp/sdk";
import type { LiveConnected, LiveSession } from "../types.ts";
import { AnalyserSource, type SpectrumSource, Tap } from "./spectrum.tsx";
import { type LiveSupport, liveSupport } from "./vm.ts";
import { holdBrowserScreenAwake } from "./wake-lock.ts";

/**
 * The gain on the remote voice before its leveler (UI-533): the realtime voice arrives near −27 dBFS, too quiet on a
 * phone, whose Chromium plays it at the call volume.
 */
const VOICE_GAIN = 6;

/** The opened local microphone and playback; only its adapter knows how to connect to the backend. */
export interface LiveLink {
  readonly source: SpectrumSource;
  connect(host: OmfpHost, threadId: string): Promise<void>;
  setMuted(muted: boolean): void;
  /** The owner's authoritative state, or no live session yet. */
  setSession?(session: LiveSession | null): void;
  /** Finishes just the utterance on a half-duplex call (UI-1300). */
  finish?(): Promise<void>;
  close(): void;
}

/** Approximate local playout times for an assistant turn, not word timings (UI-1312). */
export interface LivePlaybackProgress {
  readonly state: "playing" | "completed" | "interrupted";
  readonly elapsedMs: number;
  readonly totalMs?: number;
}

/** Lifecycle callbacks of the local media. Abort also covers a start waiting for microphone permission. */
export interface LiveMediaOptions {
  signal: AbortSignal;
  onReady(): void;
  onError(error?: Error): void;
  onPlayback(turn: number, progress: LivePlaybackProgress): void;
}

/** Why opening a call failed: the microphone (permission, no device) or the peer. */
export class LiveOpenError extends Error {
  readonly stage: "microphone" | "peer";

  constructor(stage: "microphone" | "peer", message: string) {
    super(message);
    this.name = "LiveOpenError";
    this.stage = stage;
  }
}

/** The browser APIs of a call; {@link browserLiveMedia} in a window, a fake in tests. */
export interface LiveMedia {
  /** How this window holds a call (UI-188). */
  support(): LiveSupport;
  /** Opens the local media before making the backend call (or creating a draft thread). */
  open(options: LiveMediaOptions): Promise<LiveLink>;
  /** The clock of the speaking hold (ms). */
  now(): number;
}

/** The browser's {@link LiveMedia}: `getUserMedia`, `RTCPeerConnection`, an `<audio>` element and Web Audio. */
export function browserLiveMedia(): LiveMedia {
  return {
    support: () =>
      liveSupport({
        secure: window.isSecureContext,
        webrtc: typeof RTCPeerConnection === "function" && navigator.mediaDevices?.getUserMedia !== undefined,
      }),
    now: () => performance.now(),
    open: openPeer,
  };
}

/** Opens the microphone and a peer sending it (`live.connect`). */
async function openPeer({ signal, onReady, onError }: LiveMediaOptions): Promise<LiveLink> {
  let microphone: MediaStream;
  try {
    microphone = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (error) {
    throw new LiveOpenError("microphone", errorMessage(error));
  }
  // The screen stays on while the window holds the microphone (UI-531): a phone's screen turning off would stop it.
  const awake = holdBrowserScreenAwake();
  const source = new AnalyserSource();
  const context = new AudioContext();
  const peer = new RTCPeerConnection();
  const audio = new Audio();
  const close = () => {
    awake();
    peer.close();
    for (const track of microphone.getTracks()) {
      track.stop();
    }
    audio.pause();
    audio.srcObject = null;
    source.mic?.disconnect();
    source.remote?.disconnect();
    void context.close();
  };
  try {
    // Not awaited: without a user activation `resume` waits for one; the analysers stay silent until then.
    void context.resume().catch(() => undefined);
    const output = voiceOutput(context);
    // The element plays the voice itself only while the context waits for a user activation; both stay silent while
    // the voice is held (UI-533).
    const hold = new VoiceHold(() => {
      const playback = voicePlayback(hold.held, context.state === "running");
      audio.muted = playback.elementMuted;
      output.gain.value = playback.gate;
    });
    const follow = () => hold.apply();
    context.addEventListener("statechange", follow);
    source.mic = new Tap(context, context.createMediaStreamSource(microphone));
    const [track] = microphone.getAudioTracks();
    if (track === undefined) {
      throw new Error("the microphone has no audio track");
    }
    peer.addTransceiver(track, { direction: "sendrecv", streams: [microphone] });
    // The realtime model talks over the `oai-events` channel; the window only appends the live instructions there,
    // which the realtime endpoint ignores at the start (DMN-118).
    const events = peer.createDataChannel("oai-events");
    const pending: string[] = [];
    const flush = () => {
      for (const text of pending.splice(0)) {
        events.send(
          JSON.stringify({
            type: "session.context.append",
            channel: "commentary",
            content: [{ type: "input_text", text }],
          }),
        );
      }
    };
    events.addEventListener("open", flush);
    events.addEventListener("message", (event) => hold.message(event.data));
    peer.addEventListener("track", (event) => {
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      // Chromium feeds a remote WebRTC stream into Web Audio only while a media element plays it.
      audio.autoplay = true;
      audio.srcObject = stream;
      // Refused without a user activation: Web Audio plays the voice then (see `voiceOutput`).
      void audio.play().catch(() => undefined);
      const remote = context.createMediaStreamSource(stream);
      remote.connect(output);
      // After the hold's gate: the spectrum and `speaking` (UI-184) show what the user hears.
      source.remote = new Tap(context, output);
      follow();
    });
    let ready = false;
    peer.addEventListener("connectionstatechange", () => {
      if (peer.connectionState === "failed" || peer.connectionState === "closed") {
        onError();
      } else if (peer.connectionState === "connected" && !ready) {
        ready = true;
        playReadyCue(context);
        onReady();
      }
    });
    await peer.setLocalDescription(await peer.createOffer());
    const offer = peer.localDescription?.sdp;
    if (offer === undefined || offer === "") {
      throw new Error("the browser made no SDP offer");
    }
    return {
      source,
      async connect(host, threadId) {
        const connected = await callUser<LiveConnected>(host, "live.connect", { threadId, sdpOffer: offer });
        if (signal.aborted) {
          return;
        }
        try {
          await peer.setRemoteDescription({ type: "answer", sdp: connected.sdpAnswer });
          if (signal.aborted) {
            return;
          }
          if (connected.context.length > 0) {
            hold.start();
          }
          pending.push(...connected.context);
          if (events.readyState === "open") {
            flush();
          }
        } catch (error) {
          // The plugin already accepted the call; this failure must stop it, not just close the window's peer.
          throw new LiveOpenError("peer", daemonMessage(error));
        }
      },
      setMuted(muted) {
        for (const local of microphone.getAudioTracks()) {
          local.enabled = !muted;
        }
      },
      close,
    };
  } catch (error) {
    close();
    throw new LiveOpenError("peer", errorMessage(error));
  }
}

/**
 * Keeps the voice's audio silent from the first context append until it answers the user (UI-533): once the window
 * appended the live instructions the voice often talks unasked ("Mm-hmm. I'm omfp's voice…", checked on real calls),
 * however it is told not to, and goes on over the user's first words until their speech ends that turn. The hold
 * lasts until the user spoke and every assistant turn open at that moment ended (its `turn.done`, or the user's), then
 * the next `output_transcript.added` or assistant `turn.created`, the voice's answer, releases it. `apply` makes the
 * playback follow {@link held}.
 */
export class VoiceHold {
  readonly #apply: () => void;
  #held = false;
  /** The assistant turns open now. */
  readonly #open = new Set<string>();
  /** The assistant turns open when the user first spoke, whose output answers nothing; `undefined` before. */
  #unasked: Set<string> | undefined;

  constructor(apply: () => void) {
    this.#apply = apply;
  }

  get held(): boolean {
    return this.#held;
  }

  /** Makes the playback follow the hold, e.g. once the audio context changed state. */
  apply(): void {
    this.#apply();
  }

  /** The window starts appending context: the voice goes silent. */
  start(): void {
    this.#held = true;
    this.#apply();
  }

  /** A message of the `oai-events` channel: the voice's answer to the user releases the hold. */
  message(data: unknown): void {
    if (!this.#held || typeof data !== "string") {
      return;
    }
    const event = liveEvent(data);
    switch (event?.type) {
      case "input_transcript.added":
        this.#unasked ??= new Set(this.#open);
        return;
      case "turn.created":
        if (event.role === "assistant" && event.id !== undefined) {
          this.#open.add(event.id);
          this.#answering();
        }
        return;
      case "turn.done":
        if (event.id !== undefined) {
          this.#open.delete(event.id);
          this.#unasked?.delete(event.id);
        }
        // The user's turn is over: whatever the voice says next answers it.
        if (event.role === "user") {
          this.#unasked?.clear();
        }
        return;
      case "output_transcript.added":
        this.#answering();
        return;
      default:
        return;
    }
  }

  /** The voice talks: an answer once the user spoke and no turn it started unasked is still open. */
  #answering(): void {
    if (this.#unasked?.size === 0) {
      this.#held = false;
      this.#apply();
    }
  }
}

/** What {@link VoiceHold} reads of an `oai-events` message: its type, and a turn event's role and id. */
function liveEvent(data: string): { type: unknown; role?: unknown; id?: string } | undefined {
  let event: unknown;
  try {
    event = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (typeof event !== "object" || event === null || !("type" in event)) {
    return undefined;
  }
  if (!("turn" in event) || typeof event.turn !== "object" || event.turn === null) {
    return { type: event.type };
  }
  const turn = event.turn;
  return {
    type: event.type,
    role: "role" in turn ? turn.role : undefined,
    ...("id" in turn && typeof turn.id === "string" ? { id: turn.id } : {}),
  };
}

/**
 * How the remote voice plays: through Web Audio once the context runs, else through the media element; neither while
 * `held` (UI-533). `gate` is the gain before the voice's level ({@link voiceOutput}).
 */
export function voicePlayback(held: boolean, contextRunning: boolean): { elementMuted: boolean; gate: 0 | 1 } {
  return { elementMuted: held || contextRunning, gate: held ? 0 : 1 };
}

/**
 * The remote voice's way to the speakers (UI-533), from its input, the gate the hold closes: {@link VOICE_GAIN}, a
 * compressor levelling the speech near −13 dBFS, then a limiter keeping its peaks under full scale. Measured on a
 * recorded realtime voice and on it up to 9.5 dB louder: speech −13.3 to −12.4 dBFS, peaks ≤ 0.93 (a single limiter
 * at −3 dB let louder peaks clip).
 */
function voiceOutput(context: AudioContext): GainNode {
  const gate = context.createGain();
  const gain = context.createGain();
  gain.gain.value = VOICE_GAIN;
  const leveler = context.createDynamicsCompressor();
  leveler.threshold.value = -24;
  leveler.knee.value = 10;
  leveler.ratio.value = 4;
  leveler.attack.value = 0.005;
  leveler.release.value = 0.2;
  const limiter = context.createDynamicsCompressor();
  limiter.threshold.value = -6;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0;
  limiter.release.value = 0.05;
  gate.connect(gain).connect(leveler).connect(limiter).connect(context.destination);
  return gate;
}

/**
 * The ready cue: two rising notes, 0.3 s in all, near the voice's level, straight to the speakers (the hold
 * does not silence it).
 */
function playReadyCue(context: AudioContext): void {
  const start = context.currentTime;
  for (const [index, frequency] of [660, 880].entries()) {
    const at = start + index * 0.12;
    const note = context.createOscillator();
    note.frequency.value = frequency;
    const envelope = context.createGain();
    envelope.gain.setValueAtTime(0, at);
    envelope.gain.linearRampToValueAtTime(0.25, at + 0.01);
    envelope.gain.exponentialRampToValueAtTime(0.001, at + 0.18);
    note.connect(envelope).connect(context.destination);
    note.start(at);
    note.stop(at + 0.18);
  }
}
