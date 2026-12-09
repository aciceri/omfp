/** Claude voice: Dictate PCM, Speech raw Opus and Web Audio analysers (UI-1300–UI-1302, UI-1306, UI-182–UI-184, UI-531). */
import { AnalyserSource, type SpectrumSource, Tap } from "./spectrum.tsx";
import { holdBrowserScreenAwake } from "./wake-lock.ts";

const PCM_RATE = 16_000;
const PCM_FRAMES = 1_360; // 85 ms
const BARGE_PREROLL_PACKETS = 3; // Keep about a quarter second before a trigger, including softer onsets.
const BARGE_MAX_PACKETS = 6; // At most 510 ms total, including the bridge to Dictate readiness.
const BARGE_EXPIRY_MS = 1_500;
const OPUS_CONFIG: AudioDecoderConfig = { codec: "opus", sampleRate: 48_000, numberOfChannels: 1 };
const PLAYBACK_LEAD = 0.03;
// Match the Codex speech boost for handheld browsers that may play at call instead of media volume.
const VOICE_GAIN = 6;
// Speech can deliver faster than realtime. Allow a full reply ahead, but bound both pending decode and playout.
const MAX_DECODE_QUEUE = 1_500;
const MAX_PLAYBACK_SECONDS = 30;
const MAX_OPUS_BYTES = 8_192;

type PcmSink = (base64: string) => void | Promise<void>;

export interface ClaudeMedia {
  readonly source: SpectrumSource;
  /** One send outstanding at most; while it settles, discard rather than buffering microphone audio. */
  setSink(sink: PcmSink | undefined): void;
  /** Capture starts disabled. Disable uploads for mute and throughout TTS. */
  setCaptureEnabled(enabled: boolean): void;
  /** One-shot, local detection. Only a trigger can hand the short microphone prefix to the next capture. */
  setBargeIn(listener: (() => void) | undefined): void;
  /** Cancel any armed detector or pending handoff, e.g. on mute or a different reply. */
  discardBargeInAudio(): void;
  playOpus(packetBase64: string): void;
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

  push(input: Float32Array, rate: number, send: (packet: Uint8Array) => boolean): void {
    for (const sample of input) {
      let left = PCM_RATE;
      while (left > 0) {
        const overlap = Math.min(left, rate - this.#weight);
        this.#sum += sample * overlap;
        this.#weight += overlap;
        left -= overlap;
        if (this.#weight === rate) {
          const value = Math.max(-1, Math.min(1, this.#sum / rate));
          this.#view.setInt16(this.#frames++ * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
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

/**
 * A conservative near-end detector on top of browser AEC, not a second echo canceller. Compare speech-band
 * energy to both a moving noise floor and recent loudspeaker output. Reject broadband bursts and DC; count
 * several voiced blocks while allowing short gaps between syllables. Keep no audio in the detector itself.
 */
class BargeGate {
  #low = 0;
  #band = 0;
  #noise = 0.003;
  #speaker = 0;
  #voicedMs = 0;
  #gapMs = 0;
  readonly #highPass: number;
  readonly #lowPass: number;
  readonly #rate: number;

  constructor(rate: number) {
    this.#rate = rate;
    this.#highPass = 1 - Math.exp((-2 * Math.PI * 110) / rate);
    this.#lowPass = 1 - Math.exp((-2 * Math.PI * 1_850) / rate);
  }

  speech(input: Float32Array, speakerRms: number): boolean {
    if (!input.length) return false;
    let wideEnergy = 0;
    let bandEnergy = 0;
    for (const sample of input) {
      this.#low += this.#highPass * (sample - this.#low);
      const wide = sample - this.#low;
      this.#band += this.#lowPass * (wide - this.#band);
      wideEnergy += wide * wide;
      bandEnergy += this.#band * this.#band;
    }
    const ms = (1_000 * input.length) / this.#rate;
    const rms = Math.sqrt(bandEnergy / input.length);
    this.#speaker = Math.max(speakerRms, this.#speaker * Math.exp(-ms / 100));
    const threshold = Math.max(0.009, this.#noise * 2.7, this.#speaker * 0.075);
    const voiceBand = bandEnergy >= wideEnergy * 0.25;
    if (voiceBand && rms > threshold) {
      this.#gapMs = 0;
      // A single large callback (or click) is never enough to trigger.
      this.#voicedMs += Math.min(ms, 30);
      return this.#voicedMs >= 115;
    }
    if (rms < this.#noise * 2 || !voiceBand) {
      this.#noise += (Math.min(rms, 0.015) - this.#noise) * (1 - Math.exp(-ms / 350));
    }
    this.#gapMs += ms;
    this.#voicedMs = this.#gapMs > 65 ? 0 : Math.max(0, this.#voicedMs - ms * 0.35);
    return false;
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
  const playing = new Set<AudioBufferSourceNode>();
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
  let gate: BargeGate | undefined;
  const prefix: Uint8Array[] = [];
  let handoffUntil: number | undefined;
  let handoffRoom = 0;
  let handoffTimer: ReturnType<typeof setTimeout> | undefined;
  let playbackGeneration = 0;
  let sending = false;
  let closed = false;
  let nextTime = 0;
  let timestamp = 0;

  function resolveDrains() {
    for (const resolve of drainWaiters) resolve();
    drainWaiters.clear();
  }

  function stopPlayback() {
    playbackGeneration++;
    const obsolete = decoder;
    decoder = undefined;
    nextTime = 0;
    timestamp = 0;
    if (obsolete && obsolete.state !== "closed") obsolete.close();
    for (const playback of playing) {
      playback.onended = null;
      playback.stop();
      playback.disconnect();
    }
    playing.clear();
    resolveDrains();
  }

  function updateTrack() {
    const enabled = captureEnabled || bargeIn !== undefined || handoffUntil !== undefined;
    for (const track of microphone?.getAudioTracks() ?? []) {
      if (track.enabled !== enabled) track.enabled = enabled;
    }
  }

  function clearHandoff() {
    clearTimeout(handoffTimer);
    handoffUntil = undefined;
    handoffRoom = 0;
    for (const packet of prefix) packet.fill(0);
    prefix.length = 0;
  }

  function discardBargeInAudio() {
    if (!bargeIn && handoffUntil === undefined) return;
    bargeIn = undefined;
    gate = undefined;
    clearHandoff();
    capture.reset();
    updateTrack();
  }

  function holdPrefix(packet: Uint8Array): boolean {
    prefix.push(packet.slice());
    if (bargeIn) {
      if (prefix.length > BARGE_PREROLL_PACKETS) prefix.shift()?.fill(0);
      return true;
    }
    return --handoffRoom > 0;
  }

  function drainPrefix() {
    if (!captureEnabled || !sink || handoffUntil === undefined) return;
    if (performance.now() >= handoffUntil) {
      discardBargeInAudio();
      return;
    }
    // Respect the same one-outstanding-send limit as steady-state capture. Any partial packet stays in capture
    // and is completed normally by the next live block once these buffered packets have drained.
    while (!sending && handoffUntil !== undefined) {
      const packet = prefix.shift();
      if (!packet) {
        clearHandoff();
        return;
      }
      const more = send(packet);
      packet.fill(0);
      if (!more) return;
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    sink = undefined;
    discardBargeInAudio();
    signal?.removeEventListener("abort", close);
    capture.reset();
    if (script) script.onaudioprocess = null;
    for (const track of microphone?.getTracks() ?? []) track.stop();
    releaseAwake?.();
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

  function send(packet: Uint8Array): boolean {
    const target = sink;
    if (closed || !captureEnabled || !target || sending) return false;
    try {
      const result = target(btoa(String.fromCharCode(...packet)));
      if (result !== undefined) {
        sending = true;
        void result.then(
          () => {
            sending = false;
            drainPrefix();
          },
          (error: unknown) => {
            sending = false;
            discardBargeInAudio();
            if (sink === target) report(error);
          },
        );
        return false;
      }
      return !closed && captureEnabled && target === sink;
    } catch (error) {
      discardBargeInAudio();
      report(error);
      return false;
    }
  }

  signal?.addEventListener("abort", close, { once: true });
  try {
    releaseAudioSession = holdSpeechAudioSession(browser);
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
              playing.delete(playback);
              playback.disconnect();
              if (playing.size === 0) resolveDrains();
            };
            playback.start(at);
            playing.add(playback);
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
      if (closed) return;
      if (bargeIn) {
        const input = inputBuffer.getChannelData(0);
        capture.push(input, context.sampleRate, holdPrefix);
        if (gate?.speech(input, playing.size > 0 ? (source.remote?.rms() ?? 0) : 0)) {
          const interrupt = bargeIn;
          bargeIn = undefined;
          gate = undefined;
          handoffUntil = performance.now() + BARGE_EXPIRY_MS;
          handoffRoom = BARGE_MAX_PACKETS - prefix.length;
          handoffTimer = setTimeout(discardBargeInAudio, BARGE_EXPIRY_MS);
          // Do not disable the track here: AEC and the first words would be lost while Dictate opens.
          interrupt();
        }
      } else if (handoffUntil !== undefined) {
        if (performance.now() >= handoffUntil) discardBargeInAudio();
        else if (handoffRoom > 0) {
          capture.push(inputBuffer.getChannelData(0), context.sampleRate, holdPrefix);
          drainPrefix();
        }
      } else if (captureEnabled && sink && !sending) {
        capture.push(inputBuffer.getChannelData(0), context.sampleRate, send);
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
        capture.reset();
      },
      setCaptureEnabled(enabled) {
        if (closed || captureEnabled === enabled) return;
        captureEnabled = enabled;
        if (!enabled && handoffUntil !== undefined) discardBargeInAudio();
        if (!bargeIn && handoffUntil === undefined) capture.reset();
        updateTrack();
        if (enabled) drainPrefix();
      },
      setBargeIn(listener) {
        if (closed || listener === bargeIn) return;
        discardBargeInAudio();
        if (listener) {
          bargeIn = listener;
          gate = new BargeGate(context.sampleRate);
          capture.reset();
          updateTrack();
        }
      },
      discardBargeInAudio,
      playOpus(packetBase64) {
        if (closed) return;
        const opus = decoder ?? createDecoder();
        decoder = opus;
        if (opus.decodeQueueSize >= MAX_DECODE_QUEUE) throw new Error("Claude voice decode queue is full");
        if (packetBase64.length > Math.ceil(MAX_OPUS_BYTES / 3) * 4) throw new Error("Claude Opus packet is too large");
        const bytes = Uint8Array.from(atob(packetBase64), (char) => char.charCodeAt(0));
        const duration = opusDuration(bytes);
        opus.decode(browser.audioChunk({ type: "key", timestamp, duration, data: bytes }));
        timestamp += duration;
      },
      async finishPlayback() {
        if (closed || !decoder) return;
        const generation = playbackGeneration;
        try {
          await decoder.flush();
        } catch (error) {
          if (!closed && generation === playbackGeneration) throw error;
          return;
        }
        if (generation === playbackGeneration && playing.size > 0) {
          await new Promise<void>((resolve) => drainWaiters.add(resolve));
        }
      },
      stopPlayback,
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
