// Deterministic Web Audio / WebCodecs fakes for the Claude voice spike.
import { expect, spyOn, test } from "bun:test";
import { type ClaudeMediaBrowser, openClaudeMedia } from "../../../src/live/window/claude-media.ts";

function mediaFake(sampleRate = 48_000) {
  const track = {
    enabled: true,
    stopped: false,
    stop: () => {
      track.stopped = true;
    },
  };
  const microphone = { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;
  const nodes: Node[] = [];
  class Node {
    readonly targets: Node[] = [];
    constructor() {
      nodes.push(this);
    }
    connect(target: Node) {
      this.targets.push(target);
      return target;
    }
    disconnect() {
      this.targets.length = 0;
    }
  }
  class Playback extends Node {
    buffer: AudioBuffer | null = null;
    startedAt = 0;
    stopped = false;
    onended: (() => void) | null = null;
    start(at: number) {
      this.startedAt = at;
    }
    stop() {
      this.stopped = true;
    }
    end() {
      this.onended?.();
    }
  }
  const mic = new Node();
  const script = Object.assign(new Node(), { onaudioprocess: null as ScriptProcessorNode["onaudioprocess"] });
  const playbacks: Playback[] = [];
  let released = 0;
  let remoteRms = 0.25;
  const steps: string[] = [];
  const compressors: DynamicsCompressorNode[] = [];
  const gains: GainNode[] = [];
  const destination = new Node();
  const context = {
    sampleRate,
    currentTime: 2,
    destination,
    resume: async () => {
      steps.push("resume");
    },
    close: async () => {
      released++;
    },
    createMediaStreamSource: () => mic,
    createScriptProcessor: () => script,
    createGain() {
      const gain = Object.assign(new Node(), { gain: { value: 1 } });
      gains.push(gain as unknown as GainNode);
      return gain;
    },
    createDynamicsCompressor() {
      const param = () => ({ value: Number.NaN });
      const node = Object.assign(new Node(), {
        threshold: param(),
        knee: param(),
        ratio: param(),
        attack: param(),
        release: param(),
      });
      compressors.push(node as unknown as DynamicsCompressorNode);
      return node;
    },
    createAnalyser: () =>
      Object.assign(new Node(), {
        frequencyBinCount: 512,
        getFloatTimeDomainData: (array: Float32Array) => array.fill(remoteRms),
      }),
    createBufferSource: () => {
      const playback = new Playback();
      playbacks.push(playback);
      return playback;
    },
    createBuffer: (channels: number, length: number, rate: number) => {
      const planes = Array.from({ length: channels }, () => new Float32Array(length));
      return { duration: length / rate, getChannelData: (plane: number) => planes[plane] };
    },
  };
  let awake = false;
  const decoders: AudioDecoderInit[] = [];
  let configured: AudioDecoderConfig | undefined;
  let state: CodecState = "unconfigured";
  let flushes = 0;
  const flush = Promise.withResolvers<void>();
  let deferFlush = false;
  const packets: EncodedAudioChunkInit[] = [];
  const browser: ClaudeMediaBrowser = {
    microphone: async () => {
      steps.push("microphone");
      return microphone;
    },
    context: () => context as unknown as AudioContext,
    holdAwake: () => {
      awake = true;
      return () => {
        awake = false;
      };
    },
    createDecoder(init) {
      decoders.push(init);
      return {
        get state() {
          return state;
        },
        get decodeQueueSize() {
          return packets.length;
        },
        configure(config) {
          state = "configured";
          configured = config;
        },
        decode(chunk) {
          packets.push(chunk as unknown as EncodedAudioChunkInit);
        },
        flush: async () => {
          flushes++;
          if (deferFlush) await flush.promise;
        },
        close() {
          state = "closed";
        },
      };
    },
    audioChunk: (init) => init as unknown as EncodedAudioChunk,
  };
  return {
    browser,
    track,
    nodes,
    compressors,
    gains,
    destination,
    steps,
    playbacks,
    packets,
    get microphone() {
      return microphone;
    },
    get awake() {
      return awake;
    },
    get config() {
      return configured;
    },
    get decoderState() {
      return state;
    },
    get flushes() {
      return flushes;
    },
    get contextCloses() {
      return released;
    },
    get hasCaptureListener() {
      return script.onaudioprocess !== null;
    },
    setRemoteRms(value: number) {
      remoteRms = value;
    },
    input(frames: number, value: number | ((index: number) => number)) {
      const data = Float32Array.from({ length: frames }, (_, i) => (typeof value === "number" ? value : value(i)));
      const buffer = { length: frames, getChannelData: () => data };
      script.onaudioprocess?.call(
        script as unknown as ScriptProcessorNode,
        { inputBuffer: buffer } as unknown as AudioProcessingEvent,
      );
    },
    deferFlush() {
      deferFlush = true;
      return flush;
    },
    output(frames = 960, generation = -1) {
      let closed = false;
      decoders.at(generation)?.output({
        numberOfChannels: 1,
        numberOfFrames: frames,
        sampleRate: 48_000,
        copyTo: (plane: Float32Array) => plane.fill(0.5),
        close: () => {
          closed = true;
        },
      } as unknown as AudioData);
      return closed;
    },
  };
}

function pcm(chunk: string) {
  const bytes = Uint8Array.from(atob(chunk), (char) => char.charCodeAt(0));
  const pcm = new DataView(bytes.buffer);
  return Array.from({ length: pcm.byteLength / 2 }, (_, index) => pcm.getInt16(index * 2, true));
}

// spec: UI-182, UI-183, UI-531
test("captures exact 85ms little-endian 16kHz mono chunks across 44.1kHz callback boundaries", async () => {
  const fake = mediaFake(44_100);
  const media = await openClaudeMedia({}, fake.browser);
  const chunks: string[] = [];
  media.setSink((chunk) => {
    chunks.push(chunk);
  });
  expect(fake.awake).toBe(true);
  expect(fake.track.enabled).toBe(false);
  expect(media.source.levels(0)).toEqual({ mic: 0.25, remote: 0.25 });
  fake.input(8_000, 1);
  expect(chunks).toHaveLength(0);
  media.setCaptureEnabled(true);
  fake.input(1_000, -1.5);
  fake.input(2_748, -1.5);
  expect(chunks).toHaveLength(0);
  fake.input(1, -1.5);
  media.setCaptureEnabled(false);
  media.setCaptureEnabled(true);
  fake.input(3_749, 1.5);
  expect(chunks.map(pcm)).toEqual([Array(1360).fill(-32768), Array(1360).fill(32767)]);
  media.close();
});

// spec: UI-1300, UI-183
test("discards partial, paused and backpressured audio, without starting a second send", async () => {
  const fake = mediaFake();
  const media = await openClaudeMedia({}, fake.browser);
  const chunks: string[] = [];
  const pending = Promise.withResolvers<void>();
  media.setSink((chunk) => {
    chunks.push(chunk);
    return chunks.length === 1 ? pending.promise : undefined;
  });
  media.setCaptureEnabled(true);
  fake.input(4_000, -1);
  media.setCaptureEnabled(false);
  expect(fake.track.enabled).toBe(false);
  fake.input(8_000, -1);
  media.setCaptureEnabled(true);
  fake.input(4_080, 0.5);
  fake.input(40_001, -1);
  expect(chunks).toHaveLength(1);
  pending.resolve();
  await pending.promise;
  fake.input(4_080, 0.25);
  expect(chunks.map(pcm)).toEqual([Array(1360).fill(16384), Array(1360).fill(8192)]);
  media.close();
});

// spec: UI-1302, UI-1306
test("rejects steady noise, clicks and playback bleed, and detects softer speech across brief pauses", async () => {
  const fake = mediaFake();
  const media = await openClaudeMedia({}, fake.browser);
  let interruptions = 0;
  let noise = 42;
  fake.output();
  fake.setRemoteRms(0.25);
  media.setBargeIn(() => {
    interruptions++;
  });
  expect(fake.track.enabled).toBe(true);
  const tone = (peak: number) => (i: number) => peak * Math.sin((i * 2 * Math.PI) / 120);
  for (let i = 0; i < 20; i++) fake.input(1_024, tone(0.021)); // Below speaker-bleed guard, above bare energy floor.
  fake.setRemoteRms(0);
  for (let i = 0; i < 16; i++) {
    fake.input(1_024, () => {
      noise = (Math.imul(noise, 1_664_525) + 1_013_904_223) >>> 0;
      return (noise / 2 ** 31 - 1) * 0.04;
    });
  }
  fake.input(1_024, (i) => (i === 0 ? 1 : 0));
  for (let i = 0; i < 4; i++) fake.input(1_024, 0);
  expect(interruptions).toBe(0);
  fake.setRemoteRms(0.22);
  for (let i = 0; i < 3; i++) fake.input(1_024, tone(0.03));
  fake.input(1_024, 0);
  expect(interruptions).toBe(0);
  for (let i = 0; i < 4; i++) fake.input(1_024, tone(0.028));
  expect(interruptions).toBe(1);
  for (let i = 0; i < 10; i++) fake.input(1_024, tone(0.04));
  expect(interruptions).toBe(1);
  media.close();
});

// spec: UI-1306
test("hands a bounded prefix to ready dictation in order, even while the first upload is pending", async () => {
  const fake = mediaFake();
  const media = await openClaudeMedia({}, fake.browser);
  const chunks: string[] = [];
  const firstSend = Promise.withResolvers<void>();
  media.setSink((chunk) => {
    chunks.push(chunk);
    return chunks.length === 1 ? firstSend.promise : undefined;
  });
  let interrupted = false;
  media.setBargeIn(() => {
    interrupted = true;
    media.setBargeIn(undefined);
    media.stopPlayback();
  });
  for (let i = 0; i < 24; i++) fake.input(1_024, 0);
  fake.input(1_024, 0.002); // Quiet onset before the detector can make a decision.
  for (let i = 0; i < 7; i++) fake.input(1_024, (j) => 0.05 * Math.sin((j * 2 * Math.PI) / 121));
  expect(interrupted).toBe(true);
  expect(fake.track.enabled).toBe(true);
  for (let i = 0; i < 35; i++) fake.input(1_024, -0.25);
  expect(chunks).toHaveLength(0);
  media.setCaptureEnabled(true);
  expect(chunks).toHaveLength(1);
  firstSend.resolve();
  await firstSend.promise;
  expect(chunks.length).toBeGreaterThan(2);
  expect(chunks.length).toBeLessThanOrEqual(6);
  expect(chunks.flatMap(pcm)).toContain(66);
  expect(chunks.flatMap(pcm)).toContain(-8192);
  chunks.length = 0;
  media.setCaptureEnabled(false);
  media.setCaptureEnabled(true);
  fake.input(4_080, 0.5);
  expect(chunks.map(pcm)).toEqual([Array(1_360).fill(16384)]);
  media.close();
});

// spec: UI-1306
test("discarding barge-in audio disarms the mic and leaves nothing for a later dictation", async () => {
  const fake = mediaFake();
  const media = await openClaudeMedia({}, fake.browser);
  const chunks: string[] = [];
  media.setSink((chunk) => {
    chunks.push(chunk);
  });
  let interrupted = false;
  media.setBargeIn(() => {
    interrupted = true;
  });
  for (let i = 0; i < 7; i++) fake.input(1_024, (j) => 0.09 * Math.sin((j * 2 * Math.PI) / 121));
  expect(interrupted).toBe(true);
  media.discardBargeInAudio();
  expect(fake.track.enabled).toBe(false);
  media.setCaptureEnabled(true);
  fake.input(4_080, 0.5);
  expect(chunks.map(pcm)).toEqual([Array(1_360).fill(16384)]);
  media.close();
});

// spec: UI-1306
test("expired barge-in audio cannot leak into late dictation even before the expiry timer runs", async () => {
  const fake = mediaFake();
  const media = await openClaudeMedia({}, fake.browser);
  const now = spyOn(performance, "now").mockReturnValue(0);
  const chunks: string[] = [];
  try {
    media.setSink((chunk) => {
      chunks.push(chunk);
    });
    let interrupted = false;
    media.setBargeIn(() => {
      interrupted = true;
    });
    for (let i = 0; i < 7; i++) fake.input(1_024, (j) => 0.09 * Math.sin((j * 2 * Math.PI) / 121));
    expect(interrupted).toBe(true);
    now.mockReturnValue(1_500);
    media.setCaptureEnabled(true);
    fake.input(4_080, 0.5);
    expect(chunks.map(pcm)).toEqual([Array(1_360).fill(16384)]);
  } finally {
    now.mockRestore();
    media.close();
  }
});

// spec: UI-1302
test("interrupt resets queued playback and decoder while keeping the mic and context alive", async () => {
  const fake = mediaFake();
  const errors: Error[] = [];
  const media = await openClaudeMedia({ onError: (error) => errors.push(error) }, fake.browser);
  const packet = btoa("\xf8\xff\xfe");
  media.playOpus(packet);
  fake.output();
  fake.output();
  const staleFlush = fake.deferFlush();
  const drain = media.finishPlayback();
  expect(fake.flushes).toBe(1);
  media.stopPlayback();
  expect(fake.playbacks.map((playback) => playback.stopped)).toEqual([true, true]);
  expect(fake.decoderState).toBe("closed");
  expect(fake.track.stopped).toBe(false);
  expect(fake.contextCloses).toBe(0);

  media.playOpus(packet);
  expect(fake.packets.map(({ timestamp }) => timestamp)).toEqual([0, 0]);
  expect(fake.output(960, 0)).toBe(true);
  expect(fake.playbacks).toHaveLength(2);
  expect(fake.output()).toBe(true);
  expect(fake.playbacks.at(-1)?.startedAt).toBe(2.03);
  staleFlush.reject(new DOMException("Decoder closed", "AbortError"));
  await drain;
  expect(errors).toEqual([]);
  media.close();
});

// spec: UI-1300, UI-182, UI-184, UI-531
test("decodes 48kHz Opus, schedules consecutive buffers, drains on ended, and releases on close", async () => {
  const fake = mediaFake();
  const media = await openClaudeMedia({}, fake.browser);
  const packet = btoa("\xf8\xff\xfe"); // A raw 20 ms Opus silence packet.
  media.playOpus(packet);
  media.playOpus(packet);
  expect(fake.config).toEqual({ codec: "opus", numberOfChannels: 1, sampleRate: 48_000 });
  expect(fake.packets.map(({ timestamp, duration, type }) => [timestamp, duration, type])).toEqual([
    [0, 20_000, "key"],
    [20_000, 20_000, "key"],
  ]);
  expect(fake.output()).toBe(true);
  expect(fake.output()).toBe(true);
  const [first, second] = fake.playbacks;
  expect(first?.startedAt).toBe(2.03);
  expect(second?.startedAt).toBeCloseTo(2.05);
  expect(second?.buffer?.getChannelData(0)[0]).toBe(0.5);
  expect(fake.flushes).toBe(0); // Decode and playout start before the end event.
  let drained = false;
  const drain = media.finishPlayback().then(() => {
    drained = true;
  });
  first?.end();
  await Promise.resolve();
  expect(fake.flushes).toBe(1);
  expect(drained).toBe(false);
  second?.end();
  await drain;
  expect(drained).toBe(true);

  fake.output();
  const closingDrain = media.finishPlayback();
  media.close();
  media.close();
  await closingDrain;
  expect(fake.playbacks[2]?.stopped).toBe(true);
  expect(fake.track.stopped).toBe(true);
  expect(fake.decoderState).toBe("closed");
  expect(fake.contextCloses).toBe(1);
  expect(fake.awake).toBe(false);
  expect(fake.hasCaptureListener).toBe(false);
  expect(fake.nodes.every((node) => node.targets.length === 0)).toBe(true);
  expect(fake.output()).toBe(true);
  expect(fake.playbacks).toHaveLength(3);
});

// spec: UI-1301
test("levels voice through one output path on coarse-pointer browsers and keeps other playback at unity", async () => {
  for (const coarse of [false, true]) {
    const fake = mediaFake();
    const media = await openClaudeMedia({}, { ...fake.browser, coarsePointer: coarse });
    fake.output();
    const nodes = fake.nodes;
    const gainValues = fake.gains.map((gain) => gain.gain.value);
    const [playbackGain] = fake.playbacks[0]?.targets ?? [];
    const audiblePaths = (node: (typeof nodes)[number]): number =>
      node === fake.destination ? 1 : node.targets.reduce((count, next) => count + audiblePaths(next), 0);
    expect(playbackGain && audiblePaths(playbackGain)).toBe(1);
    expect(gainValues).toEqual(coarse ? [6, 0] : [1, 0]);
    expect(fake.compressors.map((node) => `${node.threshold.value}:${node.ratio.value}`)).toEqual(
      coarse ? ["-24:4", "-6:20"] : [],
    );
    media.close();
    expect(nodes.every((node) => node.targets.length === 0)).toBe(true);
  }
});

// spec: UI-1301
test("declares call audio intent before resume and capture and restores the previous type on close", async () => {
  const fake = mediaFake();
  let type = "ambient";
  const session = {
    get type() {
      return type;
    },
    set type(next: string) {
      type = next;
      fake.steps.push(next);
    },
  };
  const media = await openClaudeMedia({}, { ...fake.browser, audioSession: () => session });
  expect(fake.steps).toEqual(["play-and-record", "resume", "microphone"]);
  fake.output();
  media.close();
  media.close();
  expect(fake.steps).toEqual(["play-and-record", "resume", "microphone", "ambient"]);
});

// spec: UI-1301
test("continues playback if audio session control is refused", async () => {
  const fake = mediaFake();
  const session = {
    get type() {
      return "auto";
    },
    set type(_next: string) {
      throw new Error("Audio session control unavailable");
    },
  };
  const media = await openClaudeMedia({}, { ...fake.browser, audioSession: () => session });
  expect(fake.steps).toEqual(["resume", "microphone"]);
  fake.output();
  expect(fake.playbacks).toHaveLength(1);
  media.close();
});

// spec: UI-186, UI-531, UI-1301
test("stops a late microphone grant after abort and releases its audio context", async () => {
  const fake = mediaFake();
  const grant = Promise.withResolvers<MediaStream>();
  const abort = new AbortController();
  const audioSession = { type: "auto" };
  const browser = { ...fake.browser, microphone: () => grant.promise, audioSession: () => audioSession };
  const open = openClaudeMedia({ signal: abort.signal }, browser);
  expect(audioSession.type).toBe("play-and-record");
  abort.abort();
  expect(audioSession.type).toBe("auto");
  grant.resolve(fake.microphone);
  await expect(open).rejects.toHaveProperty("name", "AbortError");
  expect(fake.track.stopped).toBe(true);
  expect(fake.contextCloses).toBe(1);
  expect(fake.awake).toBe(false);
});
