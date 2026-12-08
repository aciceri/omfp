// Deterministic Web Audio / WebCodecs fakes for the Claude voice spike.
import { expect, test } from "bun:test";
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
  const context = {
    sampleRate,
    currentTime: 2,
    destination: new Node(),
    resume: async () => {},
    close: async () => {
      released++;
    },
    createMediaStreamSource: () => mic,
    createScriptProcessor: () => script,
    createGain: () => Object.assign(new Node(), { gain: { value: 1 } }),
    createAnalyser: () =>
      Object.assign(new Node(), {
        frequencyBinCount: 512,
        getFloatTimeDomainData: (array: Float32Array) => array.fill(0.25),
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
  let decoderInit: AudioDecoderInit | undefined;
  let configured: AudioDecoderConfig | undefined;
  let state: CodecState = "unconfigured";
  let flushes = 0;
  const packets: EncodedAudioChunkInit[] = [];
  const browser: ClaudeMediaBrowser = {
    microphone: async () => microphone,
    context: () => context as unknown as AudioContext,
    holdAwake: () => {
      awake = true;
      return () => {
        awake = false;
      };
    },
    createDecoder(init) {
      decoderInit = init;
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
    input(frames: number, value: number) {
      const buffer = { length: frames, getChannelData: () => new Float32Array(frames).fill(value) };
      script.onaudioprocess?.call(
        script as unknown as ScriptProcessorNode,
        { inputBuffer: buffer } as unknown as AudioProcessingEvent,
      );
    },
    output(frames = 960) {
      let closed = false;
      decoderInit?.output({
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

// spec: UI-186, UI-531
test("stops a late microphone grant after abort and releases its audio context", async () => {
  const fake = mediaFake();
  const grant = Promise.withResolvers<MediaStream>();
  const abort = new AbortController();
  const open = openClaudeMedia({ signal: abort.signal }, { ...fake.browser, microphone: () => grant.promise });
  abort.abort();
  grant.resolve(fake.microphone);
  await expect(open).rejects.toHaveProperty("name", "AbortError");
  expect(fake.track.stopped).toBe(true);
  expect(fake.contextCloses).toBe(1);
  expect(fake.awake).toBe(false);
});
