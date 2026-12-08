/**
 * The browser half of a live call (UI-531..UI-533, spike S-09): the microphone, a WebRTC peer whose offer the
 * plugin relays (`live.connect`), the remote voice through Web Audio, raised to a phone's speech level, and the
 * analysers the spectrum draws. Once the peer's data channel opens it appends the live instructions the plugin
 * returned as silent context (DMN-118), and keeps the voice silent until it answers the user (UI-533); a cue says when
 * the peer connected and the voice hears the user. While the window holds the microphone it keeps the screen
 * on (UI-531). A prepared call sends synthetic silence until the user attaches the microphone and the call
 * is ready (UI-1607). Both starts buffer early microphone audio (UI-1605). {@link LiveMedia} is what the client uses; tests replace it.
 */

import { errorMessage } from "omfp/sdk";
import { AnalyserSource, type SpectrumSource, Tap } from "./spectrum.tsx";
import { loadStartupAudio, startupAudioNode } from "./startup-audio.ts";
import { type LiveSupport, liveSupport } from "./vm.ts";
import { holdBrowserScreenAwake } from "./wake-lock.ts";

/**
 * The gain on the remote voice before its leveler (UI-533): the realtime voice arrives near −27 dBFS, too quiet on a
 * phone, whose Chromium plays it at the call volume.
 */
const VOICE_GAIN = 6;

/** The browser half of one call, open: the microphone and a peer that sends it, with its offer. */
export interface LiveLink {
  /** The peer's SDP offer (one sendrecv Opus audio track and the `oai-events` data channel). */
  readonly offer: string;
  /** The analysers of the microphone and (once it arrives) the remote voice. */
  readonly source: SpectrumSource;
  /** Applies the endpoint's SDP answer. */
  answer(sdp: string): Promise<void>;
  /**
   * Appends `chunks` to the realtime session as silent context, in order, once the data channel is open (DMN-118):
   * the realtime endpoint ignores the instructions passed at the start.
   */
  context(chunks: readonly string[]): void;
  /** The peer connected, so the voice hears the microphone from now on: the ready cue. */
  ready(): void;
  /** Enables or disables the local track (UI-183). */
  setMuted(muted: boolean): void;
  /** Closes the peer, the microphone, the remote audio and the analysers. */
  close(): void;
}

/** A peer negotiated with a silent track instead of a microphone (UI-1607). */
export interface WarmLiveLink extends LiveLink {
  /** Whether the peer is connected and its data channel is open. */
  readyToActivate(): boolean;
  /** Waits for both ready states; rejects if the prepared transport fails or closes first. */
  waitUntilReady(): Promise<void>;
  /** Call directly in the mic press: captures locally and holds the input until `ready()`. */
  attach(): Promise<void>;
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
  /** Opens the microphone and a peer sending it; `onState` gets the peer's `connectionState` changes. */
  open(onState: (state: RTCPeerConnectionState) => void): Promise<LiveLink>;
  /** Opens only the peer, sending synthetic silence; never opens the microphone. */
  prepare(onState: (state: RTCPeerConnectionState) => void): Promise<WarmLiveLink>;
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
    open: (onState) => openPeer(onState, requestMicrophone()),
    prepare: (onState) => openPeer(onState),
  };
}

async function requestMicrophone(): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (error) {
    throw new LiveOpenError("microphone", errorMessage(error));
  }
}

function stopStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

function openPeer(
  onState: (state: RTCPeerConnectionState) => void,
  microphone: Promise<MediaStream>,
): Promise<LiveLink>;
function openPeer(onState: (state: RTCPeerConnectionState) => void): Promise<WarmLiveLink>;
/** Builds the same peer for both starts. Without a microphone, its context and silent source start in the gesture. */
async function openPeer(
  onState: (state: RTCPeerConnectionState) => void,
  openingMicrophone?: Promise<MediaStream>,
): Promise<LiveLink | WarmLiveLink> {
  const source = new AnalyserSource();
  const releases: (() => void)[] = [];
  let closed = false;
  const warm = openingMicrophone === undefined;
  let active = !warm;
  let microphone: MediaStream | undefined;
  let startup: AudioWorkletNode | undefined;
  let buffered: MediaStreamTrack | undefined;
  let contextApplied = false;
  let ready = false;
  let attached = false;
  let muted = false;
  const lifetime = new AbortController();
  const close = () => {
    if (!closed) {
      closed = true;
      lifetime.abort();
      for (const release of releases.splice(0).reverse()) {
        release();
      }
    }
  };
  try {
    let context: AudioContext;
    try {
      context = new AudioContext();
    } catch (error) {
      void openingMicrophone?.then(stopStream, () => undefined);
      throw error;
    }
    releases.push(() => void context.close().catch(() => undefined));
    // Not awaited: without a user activation `resume` waits for one; the analysers stay silent until then.
    void context.resume().catch(() => undefined);
    const worklet = loadStartupAudio(context);
    microphone = await openingMicrophone;
    if (microphone !== undefined) {
      const stream = microphone;
      releases.push(() => stopStream(stream));
      releases.push(holdBrowserScreenAwake());
    }
    const micOutput = async (input: MediaStream): Promise<MediaStream> => {
      const mic = context.createMediaStreamSource(input);
      source.mic = new Tap(context, mic);
      if (!(await worklet) || closed || context.state !== "running") return input;
      try {
        const node = startupAudioNode(context);
        const target = context.createMediaStreamDestination();
        target.channelCount = 1;
        node.connect(target);
        mic.connect(node);
        releases.push(() => {
          node.port.close();
          node.disconnect();
          stopStream(target.stream);
        });
        startup = node;
        [buffered] = target.stream.getAudioTracks();
        return target.stream;
      } catch {
        // Web audio processing is optional; the ordinary microphone track is the fallback.
        return input;
      }
    };
    const peer = new RTCPeerConnection();
    releases.push(() => peer.close());
    const audio = new Audio();
    releases.push(() => {
      audio.pause();
      audio.srcObject = null;
    });
    releases.push(() => {
      source.mic?.disconnect();
      source.remote?.disconnect();
    });
    let stream: MediaStream;
    let stopSilence = () => {};
    if (microphone === undefined) {
      const destination = context.createMediaStreamDestination();
      stream = destination.stream;
      let stopOscillator: (() => void) | undefined;
      let stopped = false;
      stopSilence = () => {
        if (!stopped) {
          stopped = true;
          stopStream(destination.stream);
          stopOscillator?.();
        }
      };
      releases.push(stopSilence);
      // Negotiate mono, like a typical microphone; replacing the track must not renegotiate the peer.
      destination.channelCount = 1;
      const silence = context.createGain();
      silence.gain.value = 0;
      const oscillator = context.createOscillator();
      oscillator.connect(silence).connect(destination);
      oscillator.start();
      stopOscillator = () => {
        oscillator.stop();
        oscillator.disconnect();
        silence.disconnect();
      };
    } else {
      stream = await micOutput(microphone);
    }
    const [track] = stream.getAudioTracks();
    if (track === undefined) {
      throw new Error("the local stream has no audio track");
    }
    const { sender } = peer.addTransceiver(track, { direction: "sendrecv", streams: [stream] });
    const output = voiceOutput(context);
    // The element plays the voice itself only while the context waits for a user activation; both stay silent while
    // the call is prepared or the voice is held (UI-533).
    const hold = new VoiceHold(() => {
      const playback = voicePlayback(!active || hold.held, context.state === "running");
      audio.muted = playback.elementMuted;
      output.gain.value = playback.gate;
    });
    const follow = () => hold.apply();
    follow();
    context.addEventListener("statechange", follow);
    releases.push(() => context.removeEventListener("statechange", follow));
    // The realtime model talks over the `oai-events` channel; the window only appends the live instructions there,
    // which the realtime endpoint ignores at the start (DMN-118).
    const events = peer.createDataChannel("oai-events");
    releases.push(() => events.close());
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
    const releaseStartup = () => {
      if (ready && contextApplied && events.readyState === "open") startup?.port.postMessage("ready");
    };
    events.addEventListener("open", () => {
      flush();
      releaseStartup();
    });
    events.addEventListener("message", (event) => hold.message(event.data));
    peer.addEventListener("track", (event) => {
      if (closed) {
        return;
      }
      const remoteStream = event.streams[0] ?? new MediaStream([event.track]);
      // Chromium feeds a remote WebRTC stream into Web Audio only while a media element plays it.
      audio.autoplay = true;
      audio.srcObject = remoteStream;
      // Refused without a user activation: Web Audio plays the voice then (see `voiceOutput`).
      void audio.play().catch(() => undefined);
      const remote = context.createMediaStreamSource(remoteStream);
      remote.connect(output);
      // After the hold's gate: the spectrum and `speaking` (UI-184) show what the user hears.
      source.remote = new Tap(context, output);
      follow();
    });
    peer.addEventListener("connectionstatechange", () => {
      if (!closed) {
        onState(peer.connectionState);
      }
    });
    await peer.setLocalDescription(await peer.createOffer());
    const offer = peer.localDescription?.sdp;
    if (offer === undefined || offer === "") {
      throw new Error("the browser made no SDP offer");
    }
    if (warm && context.state !== "running") {
      // Autoplay policy can suspend Web Audio indefinitely. Don't open a provider session without its silence source.
      throw new Error("the browser has not started the silent audio source");
    }
    const syncMic = () => {
      for (const local of microphone?.getAudioTracks() ?? []) {
        local.enabled = !muted && (active || buffered !== undefined);
      }
      startup?.port.postMessage(muted);
      if (buffered !== undefined) buffered.enabled = !muted;
    };
    const link: LiveLink = {
      offer,
      source,
      answer: (sdp) => peer.setRemoteDescription({ type: "answer", sdp }),
      context(chunks) {
        if (chunks.length > 0) {
          hold.start();
        }
        pending.push(...chunks);
        contextApplied = true;
        if (events.readyState === "open") {
          flush();
          releaseStartup();
        }
      },
      ready() {
        if (closed || ready || (warm && !attached)) {
          return;
        }
        if (!active) {
          active = true;
          syncMic();
          follow();
        }
        ready = true;
        if (context.state !== "running") void context.resume().catch(() => undefined);
        releaseStartup();
        playReadyCue(context);
      },
      setMuted(value) {
        muted = value;
        syncMic();
      },
      close,
    };
    if (!warm) return link;
    const readyToActivate = () =>
      !closed && context.state === "running" && peer.connectionState === "connected" && events.readyState === "open";
    const cancelled = () => new DOMException("the prepared call closed", "AbortError");
    const attachMicrophone = async () => {
      try {
        const local = await requestMicrophone();
        if (closed) {
          // getUserMedia cannot be cancelled while the browser is asking permission.
          stopStream(local);
          throw cancelled();
        }
        microphone = local;
        releases.push(() => stopStream(local));
        releases.push(holdBrowserScreenAwake());
        const stream = await micOutput(local);
        if (closed) throw cancelled();
        syncMic();
        const [micTrack] = stream.getAudioTracks();
        if (micTrack === undefined) {
          throw new LiveOpenError("microphone", "the microphone has no audio track");
        }
        await sender.replaceTrack(micTrack);
        if (closed) {
          throw cancelled();
        }
        stopSilence();
        attached = true;
      } catch (error) {
        if (closed) {
          throw cancelled();
        }
        close();
        throw error instanceof LiveOpenError ? error : new LiveOpenError("peer", errorMessage(error));
      }
    };
    let attachment: Promise<void> | undefined;
    return {
      ...link,
      readyToActivate,
      waitUntilReady() {
        return new Promise<void>((resolve, reject) => {
          const watch = new AbortController();
          const check = () => {
            if (closed) {
              watch.abort();
              reject(cancelled());
            } else if (
              peer.connectionState === "failed" ||
              peer.connectionState === "closed" ||
              events.readyState === "closing" ||
              events.readyState === "closed"
            ) {
              watch.abort();
              reject(new LiveOpenError("peer", "the prepared transport closed before it connected"));
            } else if (readyToActivate()) {
              watch.abort();
              resolve();
            }
          };
          const options = { signal: watch.signal };
          peer.addEventListener("connectionstatechange", check, options);
          context.addEventListener("statechange", check, options);
          events.addEventListener("open", check, options);
          events.addEventListener("closing", check, options);
          events.addEventListener("close", check, options);
          lifetime.signal.addEventListener("abort", check, options);
          check();
        });
      },
      attach() {
        if (closed) {
          return Promise.reject(cancelled());
        }
        if (attachment === undefined) {
          // Retry playback within the mic press too, in case the context or element did not start during prepare.
          void context.resume().catch(() => undefined);
          if (audio.srcObject !== null) {
            void audio.play().catch(() => undefined);
          }
          attachment = attachMicrophone();
        }
        return attachment;
      },
    };
  } catch (error) {
    close();
    throw error instanceof LiveOpenError ? error : new LiveOpenError("peer", errorMessage(error));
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
 * compressor levelling speech, a +3 dB make-up stage for quiet playback (UI-1609), then a peak limiter.
 * The make-up gain stays before the limiter so it does not raise the level of loud peaks after limiting.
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
  const makeup = context.createGain();
  makeup.gain.value = 10 ** (3 / 20);
  const limiter = context.createDynamicsCompressor();
  limiter.threshold.value = -6;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0;
  limiter.release.value = 0.05;
  gate.connect(gain).connect(leveler).connect(makeup).connect(limiter).connect(context.destination);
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
