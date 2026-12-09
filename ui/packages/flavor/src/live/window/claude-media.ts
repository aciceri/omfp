/** Claude voice: Dictate PCM, Speech raw Opus and Web Audio analysers (UI-1300–UI-1302, UI-1306–UI-1307, UI-1312–UI-1313, UI-182–UI-184, UI-531). */
import { ClaudeBargeIn } from "./claude-barge-in.ts";
import { CLAUDE_PLAYBACK_AHEAD_MS } from "./claude-playback-limit.ts";
import { AnalyserSource, type SpectrumSource, Tap } from "./spectrum.tsx";
import { holdBrowserScreenAwake } from "./wake-lock.ts";

const PCM_RATE = 16_000;
const PCM_FRAMES = 1_360; // 85 ms
const CAPTURE_MAX_PACKETS = 6; // 510 ms waiting, plus the single upload in flight.
const CAPTURE_FINISH_MS = 2_500; // Bound the entire drain, including any upload already in flight.
const BARGE_PREROLL_PACKETS = 7; // 595 ms for softer onsets and delayed voiced evidence.
const BARGE_MAX_PACKETS = 28; // 2.38 s of queued audio, including the bridge to Dictate readiness.
const BARGE_EXPIRY_MS = 2_400; // Even with a stalled handshake or upload, keep no prefix after this deadline.
const OPUS_CONFIG: AudioDecoderConfig = { codec: "opus", sampleRate: 48_000, numberOfChannels: 1 };
const PLAYBACK_LEAD = 0.03;
// Match the Codex speech boost for handheld browsers that may play at call instead of media volume.
const VOICE_GAIN = 6;
// Speech can deliver faster than realtime. Allow long accepted replies without throttling the RPC polls
// (the daemon has its own smaller packet queue). Bound ahead-of-clock playout and pending decode separately.
const MAX_DECODE_QUEUE = 1_500;
const MAX_PLAYBACK_SECONDS = CLAUDE_PLAYBACK_AHEAD_MS / 1_000;
const MAX_OPUS_BYTES = 8_192;
// Low energy over an 85 ms Dictate packet, and shorter than barge-in's minimum voiced duration. Keep the
// tones above the detector's speech band to reduce false triggers without gating the microphone.
const CUE_SECONDS = 0.045;
const CUE_PEAK = 0.022;
const READY_CUE_GRACE_MS = 1_000;
const CUE_FREQUENCY = { ready: 2_400, action: 2_950 };
type ClaudeCue = keyof typeof CUE_FREQUENCY;

type PcmSink = (base64: string) => void | Promise<void>;

export interface ClaudeMedia {
  readonly source: SpectrumSource;
  /** One send outstanding at most, with a short local FIFO while dictation is ready. */
  setSink(sink: PcmSink | undefined): void;
  /** Capture starts disabled. Disable uploads for mute and throughout TTS. */
  setCaptureEnabled(enabled: boolean): void;
  /** Stop recording and drain buffered audio. False if capture was revoked before the drain completed. */
  finishCapture(): Promise<boolean>;
  /** One-shot, local detection. Only a trigger can hand the short microphone prefix to the next capture. */
  setBargeIn(listener: (() => void) | undefined): void;
  /** Cancel any armed detector or pending handoff, e.g. on mute or a different reply. */
  discardBargeInAudio(): void;
  /** Best-effort notification over the browser's output only. */
  playCue(cue: ClaudeCue): void;
  stopCues(): void;
  playOpus(packetBase64: string): void;
  /** Approximate PCM played on the AudioContext clock; excludes lead and packet starvation. */
  playbackProgress(): { elapsedMs: number; totalMs?: number } | undefined;
  /** After the last packet of a reply: flush decode and wait for audible playback to end (or be stopped). */
  finishPlayback(): Promise<void>;
  /** Clears only playback, leaving microphone and AudioContext open for the next turn. */
  stopPlayback(): void;
  close(): void;
}

/** Injectable browser APIs; tests never ask for a microphone or play sound. */
export interface ClaudeMediaBrowser {
  microphone(): Promise<MediaStream>;
  context(): AudioContext;
  readonly coarsePointer?: boolean;
  audioSession?(): { type: string } | undefined;
  holdAwake(): () => void;
  createDecoder(
    init: AudioDecoderInit,
  ): Pick<AudioDecoder, "state" | "decodeQueueSize" | "configure" | "decode" | "flush" | "close">;
  audioChunk(init: EncodedAudioChunkInit): EncodedAudioChunk;
}

function browserMedia(): ClaudeMediaBrowser {
  if (!globalThis.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    throw new Error("Claude voice needs microphone access in a secure context (HTTPS or localhost)");
  }
  if (
    typeof AudioContext !== "function" ||
    typeof AudioDecoder !== "function" ||
    typeof EncodedAudioChunk !== "function"
  ) {
    throw new Error("This browser does not support WebCodecs audio playback for Claude voice");
  }
  return {
    microphone: () =>
      navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      }),
    context: () => new AudioContext(),
    // Use the primary input as a handheld hint, not OS/browser identity or the presence of a touch screen alone.
    coarsePointer: globalThis.matchMedia?.("(pointer: coarse)").matches ?? false,
    audioSession: () => (navigator as Navigator & { audioSession?: { type: string } }).audioSession,
    holdAwake: holdBrowserScreenAwake,
    createDecoder: (init) => new AudioDecoder(init),
    audioChunk: (init) => new EncodedAudioChunk(init),
  };
}

/** Declare capture + playback intent where supported, without choosing a device or assuming a speaker route. */
function holdSpeechAudioSession(browser: ClaudeMediaBrowser): (() => void) | undefined {
  try {
    const session = browser.audioSession?.();
    if (!session) return undefined;
    const previous = session.type;
    if (previous === "play-and-record") return undefined;
    session.type = "play-and-record";
    return () => {
      try {
        if (session.type === "play-and-record") session.type = previous;
      } catch {
        // The browser may refuse this hint; never prevent release of media resources.
      }
    };
  } catch {
    // Optional on both start and stop. Keep the default route if unavailable or refused.
    return undefined;
  }
}

/** The overlap of each input sample with each output sample is averaged (integer phase, no block-boundary drift). */
class PcmCapture {
  readonly #bytes = new Uint8Array(PCM_FRAMES * 2);
  readonly #view = new DataView(this.#bytes.buffer);
  #frames = 0;
  #weight = 0;
  #sum = 0;

  reset(): void {
    this.#bytes.fill(0);
    this.#frames = 0;
    this.#weight = 0;
    this.#sum = 0;
  }

  #sample(value: number): void {
    const clamped = Math.max(-1, Math.min(1, value));
    this.#view.setInt16(this.#frames++ * 2, Math.round(clamped * (clamped < 0 ? 32768 : 32767)), true);
  }

  takeTail(): Uint8Array {
    // Average only recorded input for the last sample, including at a fractional resampling boundary.
    if (this.#weight > 0) this.#sample(this.#sum / this.#weight);
    const tail = this.#bytes.slice(0, this.#frames * 2);
    this.reset();
    return tail;
  }

  push(input: Float32Array, rate: number, send: (packet: Uint8Array) => boolean): void {
    for (const sample of input) {
      let left = PCM_RATE;
      while (left > 0) {
        const overlap = Math.min(left, rate - this.#weight);
        this.#sum += sample * overlap;
        this.#weight += overlap;
        left -= overlap;
        if (this.#weight === rate) {
          this.#sample(this.#sum / rate);
          this.#weight = 0;
          this.#sum = 0;
          if (this.#frames === PCM_FRAMES) {
            this.#frames = 0;
            const more = send(this.#bytes);
            this.#bytes.fill(0);
            if (!more) return;
          }
        }
      }
    }
  }
}

/** Opus table of contents (RFC 6716 §3.1): frame duration in µs times frames per packet. */
function opusDuration(bytes: Uint8Array): number {
  const toc = bytes[0];
  if (toc === undefined) throw new Error("Empty Claude Opus packet");
  const config = toc >> 3;
  const duration =
    config >= 16
      ? 2_500 << (config & 3)
      : config >= 12
        ? 10_000 << (config & 1)
        : config % 4 === 3
          ? 60_000
          : 10_000 << (config & 3);
  const code = toc & 3;
  const frames = code === 0 ? 1 : code === 3 ? (bytes[1] ?? 0) & 63 : 2;
  if (frames === 0 || frames * duration > 120_000) throw new Error("Invalid Claude Opus packet duration");
  return frames * duration;
}

export async function openClaudeMedia(
  { signal, onError }: { signal?: AbortSignal; onError?: (error: Error) => void } = {},
  browser = browserMedia(),
): Promise<ClaudeMedia> {
  signal?.throwIfAborted();
  const context = browser.context();
  const source = new AnalyserSource();
  const capture = new PcmCapture();
  const cues = new Set<AudioBufferSourceNode>();
  let cueThrough = 0;
  let readyCueUntil: number | undefined;
  const playing = new Map<AudioBufferSourceNode, { at: number; duration: number }>();
  let playedSeconds = 0;
  let decodedSeconds = 0;
  let playbackFinal = false;
  const drainWaiters = new Set<() => void>();
  let decoder: ReturnType<ClaudeMediaBrowser["createDecoder"]> | undefined;
  let microphone: MediaStream | undefined;
  let mic: MediaStreamAudioSourceNode | undefined;
  let script: ScriptProcessorNode | undefined;
  let silent: GainNode | undefined;
  let output: GainNode | undefined;
  let leveler: DynamicsCompressorNode | undefined;
  let limiter: DynamicsCompressorNode | undefined;
  let releaseAudioSession: (() => void) | undefined;
  let releaseAwake: (() => void) | undefined;
  let sink: PcmSink | undefined;
  let captureEnabled = false;
  let bargeIn: (() => void) | undefined;
  let gate: ClaudeBargeIn | undefined;
  const prefix: Uint8Array[] = [];
  let handoffUntil: number | undefined;
  let handoffTimer: ReturnType<typeof setTimeout> | undefined;
  let playbackGeneration = 0;
  const captured: Uint8Array[] = [];
  let captureGeneration = 0;
  let sending = false;
  let finishDrain: ((drained: boolean, error?: Error) => void) | undefined;
  let closed = false;
  let nextTime = 0;
  let timestamp = 0;

  function resolveDrains() {
    for (const resolve of drainWaiters) resolve();
    drainWaiters.clear();
  }

  function stopCues() {
    readyCueUntil = undefined;
    for (const node of cues) {
      node.onended = null;
      node.disconnect();
      node.stop();
    }
    cues.clear();
    cueThrough = 0;
  }

  function playCue(cue: ClaudeCue) {
    if (closed) return;
    if (context.state !== "running") {
      // A new call may become ready before the context resumes. Never revive action cues or force a resume.
      if (cue === "ready" && context.state === "suspended") readyCueUntil ??= performance.now() + READY_CUE_GRACE_MS;
      return;
    }
    if (cue === "ready") readyCueUntil = undefined;
    // Keep cues out of the speech boost, analyser and capture graph. Browser AEC still handles acoustic leakage.
    let node: AudioBufferSourceNode | undefined;
    try {
      const rate = context.sampleRate;
      const length = Math.round(rate * CUE_SECONDS);
      const buffer = context.createBuffer(1, length, rate);
      const samples = buffer.getChannelData(0);
      for (let i = 0; i < length; i++) {
        const envelope = Math.sin((Math.PI * i) / (length - 1)) ** 2;
        samples[i] = CUE_PEAK * envelope * Math.sin((2 * Math.PI * CUE_FREQUENCY[cue] * i) / rate);
      }
      const tone = context.createBufferSource();
      node = tone;
      tone.buffer = buffer;
      tone.connect(context.destination);
      tone.onended = () => {
        cues.delete(tone);
        tone.disconnect();
      };
      // Keep adjacent cues distinct without holding back either capture or Read Aloud.
      const at = Math.max(context.currentTime, cueThrough);
      tone.start(at);
      cueThrough = at + buffer.duration;
      cues.add(tone);
    } catch {
      // Cues are optional; unavailable media output should not interrupt dictation or read-aloud.
      node?.disconnect();
    }
  }

  function flushReadyCue() {
    if (context.state !== "running" || readyCueUntil === undefined) return;
    const eligible = performance.now() < readyCueUntil;
    readyCueUntil = undefined;
    if (eligible) playCue("ready");
  }

  function stopPlayback() {
    playbackGeneration++;
    const obsolete = decoder;
    decoder = undefined;
    nextTime = 0;
    timestamp = 0;
    if (obsolete && obsolete.state !== "closed") obsolete.close();
    for (const playback of playing.keys()) {
      playback.onended = null;
      playback.stop();
      playback.disconnect();
    }
    playing.clear();
    resetProgress();
    resolveDrains();
  }

  function resetProgress() {
    playedSeconds = 0;
    decodedSeconds = 0;
    playbackFinal = false;
  }

  function playbackProgress() {
    if (decodedSeconds === 0) return undefined;
    const now = context.currentTime;
    let elapsed = playedSeconds;
    for (const { at, duration } of playing.values()) {
      elapsed += Math.max(0, Math.min(duration, now - at));
    }
    return {
      elapsedMs: Math.round(Math.min(elapsed, decodedSeconds) * 1_000),
      ...(playbackFinal ? { totalMs: Math.round(decodedSeconds * 1_000) } : {}),
    };
  }

  function updateTrack() {
    const enabled = !finishDrain && (captureEnabled || bargeIn !== undefined || handoffUntil !== undefined);
    for (const track of microphone?.getAudioTracks() ?? []) {
      if (track.enabled !== enabled) track.enabled = enabled;
    }
  }

  function clearHandoff() {
    clearTimeout(handoffTimer);
    handoffUntil = undefined;
    for (const packet of prefix) packet.fill(0);
    prefix.length = 0;
  }

  function discardBargeInAudio() {
    if (!bargeIn && handoffUntil === undefined) return;
    bargeIn = undefined;
    gate?.clear();
    gate = undefined;
    clearHandoff();
    if (finishDrain) clearCaptured(); // An expired or revoked prefix cannot be used to finish the turn.
    capture.reset();
    updateTrack();
  }

  function holdPrefix(packet: Uint8Array): boolean {
    if (bargeIn && prefix.length >= BARGE_PREROLL_PACKETS) prefix.shift()?.fill(0);
    // Once triggered, keep the oldest packets (the onset) under overload. Drop whole newer packets,
    // but keep resampling so that the next packet can use a slot as soon as the drain frees it.
    if (prefix.length < BARGE_MAX_PACKETS) prefix.push(packet.slice());
    return true;
  }

  function clearCaptured() {
    captureGeneration++;
    for (const packet of captured) packet.fill(0);
    captured.length = 0;
    finishDrain?.(false);
  }

  function drainCapture() {
    while (!closed && (captureEnabled || finishDrain) && sink && !sending) {
      if (handoffUntil !== undefined && performance.now() >= handoffUntil) discardBargeInAudio();
      if (!captureEnabled && !finishDrain) return;
      // A triggered prefix always goes first. Keep its expiry until the last prefix send settles, even when
      // finishing; the final short packet is in the normal queue and follows the prefix.
      const packet = handoffUntil === undefined ? captured.shift() : prefix.shift();
      if (!packet) {
        if (handoffUntil === undefined) {
          finishDrain?.(true);
          return;
        }
        clearHandoff();
        continue;
      }
      send(packet, sink, captureGeneration);
      packet.fill(0);
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    sink = undefined;
    discardBargeInAudio();
    clearCaptured();
    signal?.removeEventListener("abort", close);
    capture.reset();
    if (script) script.onaudioprocess = null;
    for (const track of microphone?.getTracks() ?? []) track.stop();
    releaseAwake?.();
    context.removeEventListener("statechange", flushReadyCue);
    stopCues();
    stopPlayback();
    source.mic?.disconnect();
    source.mic = undefined;
    source.remote?.disconnect();
    source.remote = undefined;
    mic?.disconnect();
    script?.disconnect();
    silent?.disconnect();
    output?.disconnect();
    leveler?.disconnect();
    limiter?.disconnect();
    void context.close().catch(() => undefined);
    releaseAudioSession?.();
  }

  function report(error: unknown) {
    if (!closed) onError?.(error instanceof Error ? error : new Error(String(error)));
  }

  function send(packet: Uint8Array, target: PcmSink, generation: number) {
    const failed = (error: unknown) => {
      if (generation !== captureGeneration) return;
      clearCaptured();
      discardBargeInAudio();
      capture.reset();
      report(error);
    };
    sending = true;
    try {
      const result = target(btoa(String.fromCharCode(...packet)));
      if (result !== undefined) {
        void result.then(
          () => {
            sending = false;
            drainCapture();
          },
          (error: unknown) => {
            sending = false;
            failed(error);
            drainCapture();
          },
        );
        return;
      }
    } catch (error) {
      failed(error);
    }
    sending = false;
  }

  signal?.addEventListener("abort", close, { once: true });
  try {
    releaseAudioSession = holdSpeechAudioSession(browser);
    context.addEventListener("statechange", flushReadyCue);
    // Start the context in the window's original click; don't wait for resume, which may await activation.
    void context.resume().catch(report);
    output = context.createGain();
    if (browser.coarsePointer) {
      // Same stages as the Codex leveler: boost quiet speech, compress, then limit peaks before the default sink.
      output.gain.value = VOICE_GAIN;
      leveler = context.createDynamicsCompressor();
      leveler.threshold.value = -24;
      leveler.knee.value = 10;
      leveler.ratio.value = 4;
      leveler.attack.value = 0.005;
      leveler.release.value = 0.2;
      limiter = context.createDynamicsCompressor();
      limiter.threshold.value = -6;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0;
      limiter.release.value = 0.05;
      output.connect(leveler).connect(limiter).connect(context.destination);
    } else {
      output.connect(context.destination);
    }
    source.remote = new Tap(context, limiter ?? output);
    function createDecoder() {
      const generation = playbackGeneration;
      const opus = browser.createDecoder({
        output(frame) {
          try {
            if (closed || generation !== playbackGeneration || !output) return;
            const at = Math.max(nextTime, context.currentTime + PLAYBACK_LEAD);
            if (at + frame.numberOfFrames / frame.sampleRate > context.currentTime + MAX_PLAYBACK_SECONDS) {
              throw new Error("Claude voice playback queue is full");
            }
            const audio = context.createBuffer(frame.numberOfChannels, frame.numberOfFrames, frame.sampleRate);
            for (let channel = 0; channel < frame.numberOfChannels; channel++) {
              frame.copyTo(audio.getChannelData(channel), { planeIndex: channel, format: "f32-planar" });
            }
            const playback = context.createBufferSource();
            playback.buffer = audio;
            playback.connect(output);
            playback.onended = () => {
              if (generation !== playbackGeneration) return;
              if (playing.delete(playback)) playedSeconds += audio.duration;
              playback.disconnect();
              if (playing.size === 0) resolveDrains();
            };
            playback.start(at);
            playing.set(playback, { at, duration: audio.duration });
            decodedSeconds += audio.duration;
            nextTime = at + audio.duration;
          } catch (error) {
            report(error);
          } finally {
            frame.close();
          }
        },
        error(error) {
          if (generation === playbackGeneration) report(error);
        },
      });
      // No OpusHead description: this stream is raw Opus packets, not Ogg.
      try {
        opus.configure(OPUS_CONFIG);
      } catch (error) {
        if (opus.state !== "closed") opus.close();
        throw error;
      }
      return opus;
    }
    decoder = createDecoder();
    const stream = await browser.microphone();
    if (closed) {
      for (const track of stream.getTracks()) track.stop();
      signal?.throwIfAborted();
    }
    microphone = stream;
    for (const track of microphone.getAudioTracks()) track.enabled = false;
    releaseAwake = browser.holdAwake();
    mic = context.createMediaStreamSource(stream);
    source.mic = new Tap(context, mic);
    // No worklet module or worker URL needed in this spike. Explicit mono input, silent output keeps the node running.
    script = context.createScriptProcessor(1024, 1, 1);
    silent = context.createGain();
    silent.gain.value = 0;
    mic.connect(script).connect(silent).connect(context.destination);
    script.onaudioprocess = ({ inputBuffer }) => {
      if (closed || finishDrain) return;
      if (handoffUntil !== undefined && performance.now() >= handoffUntil) discardBargeInAudio();
      if (bargeIn) {
        const input = inputBuffer.getChannelData(0);
        capture.push(input, context.sampleRate, holdPrefix);
        if (gate?.speech(input, playing.size > 0 ? (source.remote?.rms() ?? 0) : 0)) {
          const interrupt = bargeIn;
          bargeIn = undefined;
          gate.clear();
          gate = undefined;
          handoffUntil = performance.now() + BARGE_EXPIRY_MS;
          handoffTimer = setTimeout(discardBargeInAudio, BARGE_EXPIRY_MS);
          // Do not disable the track here: AEC and the first words would be lost while Dictate opens.
          interrupt();
        }
      } else if (handoffUntil !== undefined) {
        capture.push(inputBuffer.getChannelData(0), context.sampleRate, holdPrefix);
        drainCapture();
      } else if (captureEnabled && sink) {
        const generation = captureGeneration;
        capture.push(inputBuffer.getChannelData(0), context.sampleRate, (packet) => {
          // Drop the newest *complete* packet if full, without losing the callback remainder or resampling phase.
          if (captured.length < CAPTURE_MAX_PACKETS) captured.push(packet.slice());
          drainCapture();
          return generation === captureGeneration;
        });
      } else {
        capture.reset();
      }
    };
    return {
      source,
      setSink(next) {
        if (closed || next === sink) return;
        sink = next;
        discardBargeInAudio();
        clearCaptured();
        capture.reset();
      },
      setCaptureEnabled(enabled) {
        if (closed || (captureEnabled === enabled && !finishDrain)) return;
        captureEnabled = enabled;
        if (!enabled) {
          readyCueUntil = undefined;
          clearCaptured();
          if (handoffUntil !== undefined) discardBargeInAudio();
        }
        if (!bargeIn && handoffUntil === undefined) capture.reset();
        updateTrack();
        if (enabled) drainCapture();
      },
      finishCapture() {
        if (closed || !captureEnabled || !sink) return Promise.resolve(false);
        captureEnabled = false;
        readyCueUntil = undefined;
        const tail = capture.takeTail();
        if (tail.length > 0) captured.push(tail);
        return new Promise<boolean>((resolve, reject) => {
          const deadline = setTimeout(() => {
            finishDrain?.(false, new Error("Timed out sending the last Claude voice audio"));
            clearCaptured();
            discardBargeInAudio();
          }, CAPTURE_FINISH_MS);
          finishDrain = (drained, error) => {
            finishDrain = undefined;
            clearTimeout(deadline);
            if (error) reject(error);
            else resolve(drained);
          };
          updateTrack();
          drainCapture();
        });
      },
      setBargeIn(listener) {
        if (closed || listener === bargeIn) return;
        discardBargeInAudio();
        if (listener) {
          bargeIn = listener;
          gate = new ClaudeBargeIn(context.sampleRate);
          capture.reset();
          updateTrack();
        }
      },
      discardBargeInAudio,
      playCue,
      stopCues,
      playOpus(packetBase64) {
        if (closed) return;
        // The adapter waits for the previous reply to drain before accepting another.
        if (playbackFinal && playing.size === 0) resetProgress();
        if (handoffUntil !== undefined) discardBargeInAudio();
        const opus = decoder ?? createDecoder();
        decoder = opus;
        if (opus.decodeQueueSize >= MAX_DECODE_QUEUE) throw new Error("Claude voice decode queue is full");
        if (packetBase64.length > Math.ceil(MAX_OPUS_BYTES / 3) * 4) throw new Error("Claude Opus packet is too large");
        const bytes = Uint8Array.from(atob(packetBase64), (char) => char.charCodeAt(0));
        const duration = opusDuration(bytes);
        opus.decode(browser.audioChunk({ type: "key", timestamp, duration, data: bytes }));
        timestamp += duration;
      },
      playbackProgress,
      async finishPlayback() {
        if (closed || !decoder) return;
        const generation = playbackGeneration;
        try {
          await decoder.flush();
        } catch (error) {
          if (!closed && generation === playbackGeneration) throw error;
          return;
        }
        if (generation !== playbackGeneration) return;
        playbackFinal = true;
        if (playing.size > 0) await new Promise<void>((resolve) => drainWaiters.add(resolve));
      },
      stopPlayback,
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
