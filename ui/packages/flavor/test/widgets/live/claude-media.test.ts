// Deterministic Web Audio / WebCodecs fakes for the Claude voice spike.
import { expect, spyOn, test } from "bun:test";
import { FakeClient, testHost } from "../../../../app/test/support/host.tsx";
import type { LiveSession } from "../../../src/live/types.ts";
import { claudeClientMedia } from "../../../src/live/window/claude-client-media.ts";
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
  const contextEvents = new EventTarget();
  const context = {
    addEventListener: contextEvents.addEventListener.bind(contextEvents),
    removeEventListener: contextEvents.removeEventListener.bind(contextEvents),
    sampleRate,
    currentTime: 2,
    state: "running" as AudioContextState,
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
        flush: () => {
          flushes++;
          return deferFlush ? flush.promise : Promise.resolve();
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
    setAudioState(value: AudioContextState) {
      context.state = value;
      contextEvents.dispatchEvent(new Event("statechange"));
    },
    setAudioTime(seconds: number) {
      context.currentTime = seconds;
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

// A synthetic voiced syllable with a moving fundamental, changing harmonics and a soft/loud envelope.
function voicedSpeech(rate = 48_000, peak = 0.06) {
  let phase = 0;
  let index = 0;
  return () => {
    const t = index++ / rate;
    phase += (2 * Math.PI * (135 + 21 * Math.sin(2 * Math.PI * 3 * t))) / rate;
    const envelope = 0.76 + 0.24 * Math.sin(2 * Math.PI * 5 * t);
    return peak * envelope * (Math.sin(phase) + 0.38 * Math.sin(phase * 2) + 0.24 * Math.cos(phase * 4));
  };
}

function pcm(chunk: string) {
  const bytes = Uint8Array.from(atob(chunk), (char) => char.charCodeAt(0));
  const pcm = new DataView(bytes.buffer);
  return Array.from({ length: pcm.byteLength / 2 }, (_, index) => pcm.getInt16(index * 2, true));
}

// spec: UI-1307
test("cues are brief, quiet, playback-only, cancellable, and skipped while autoplay is blocked", async () => {
  const fake = mediaFake();
  const media = await openClaudeMedia({}, fake.browser);
  const chunks: string[] = [];
  media.setSink((chunk) => {
    chunks.push(chunk);
  });
  media.setCaptureEnabled(true);
  fake.setAudioState("suspended");
  media.playCue("action");
  expect(fake.playbacks).toHaveLength(0);
  expect(fake.steps).toEqual(["resume", "microphone"]); // No attempt to resume outside the click.
  fake.setAudioState("running");
  media.playCue("ready");
  media.playCue("action");
  expect(fake.playbacks).toHaveLength(2);
  expect(fake.track.enabled).toBe(true);
  expect(chunks).toHaveLength(0); // Nothing synthesized is delivered to the microphone sink.
  expect(fake.playbacks[0]?.startedAt).toBe(2);
  expect(fake.playbacks[1]?.startedAt).toBeCloseTo(2.045);
  for (const playback of fake.playbacks) {
    expect(playback.targets.map((target) => target === fake.destination)).toEqual([true]);
    expect(playback.buffer?.duration).toBeLessThan(0.06);
    const samples = playback.buffer?.getChannelData(0) ?? [];
    expect(Math.max(...Array.from(samples, Math.abs))).toBeLessThan(0.03);
  }
  expect(Array.from(fake.playbacks[0]?.buffer?.getChannelData(0) ?? [])).not.toEqual(
    Array.from(fake.playbacks[1]?.buffer?.getChannelData(0) ?? []),
  );
  fake.input(4_080, 0.25);
  expect(chunks.map(pcm)).toEqual([Array(1360).fill(8192)]); // Speech isn't gated or delayed by the cue.
  media.stopCues();
  expect(fake.playbacks.map((playback) => [playback.stopped, playback.targets.length])).toEqual([
    [true, 0],
    [true, 0],
  ]);
  expect(fake.track.enabled).toBe(true);
  media.playCue("action");
  media.close();
  expect(fake.playbacks.at(-1)?.stopped).toBe(true);
});

// spec: UI-1307
test("holds at most one ready cue through a brief context suspension and discards stale or cancelled cues", async () => {
  const fake = mediaFake();
  const now = spyOn(performance, "now").mockReturnValue(0);
  fake.setAudioState("suspended");
  const media = await openClaudeMedia({}, fake.browser);
  try {
    media.setCaptureEnabled(true);
    media.playCue("ready");
    media.playCue("ready");
    media.playCue("action");
    expect(fake.playbacks).toHaveLength(0);
    now.mockReturnValue(250);
    fake.setAudioState("running");
    fake.setAudioState("running");
    expect(fake.playbacks).toHaveLength(1);

    fake.setAudioState("suspended");
    media.playCue("ready");
    now.mockReturnValue(1_251);
    fake.setAudioState("running");
    expect(fake.playbacks).toHaveLength(1);

    fake.setAudioState("suspended");
    media.playCue("ready");
    media.stopCues(); // Muting the adapter clears pending readiness.
    fake.setAudioState("running");
    expect(fake.playbacks).toHaveLength(1);

    fake.setAudioState("suspended");
    media.playCue("ready");
    media.close();
    fake.setAudioState("running");
    expect(fake.playbacks).toHaveLength(1);
    expect(fake.steps).toEqual(["resume", "microphone"]);
  } finally {
    now.mockRestore();
    media.close();
  }
});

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
test("resamples through delayed writes, sends in FIFO order and drops only whole overflow packets", async () => {
  const fake = mediaFake();
  const media = await openClaudeMedia({}, fake.browser);
  const chunks: string[] = [];
  const writes: ReturnType<typeof Promise.withResolvers<void>>[] = [];
  media.setSink((chunk) => {
    chunks.push(chunk);
    const write = Promise.withResolvers<void>();
    writes.push(write);
    return write.promise;
  });
  try {
    media.setCaptureEnabled(true);
    fake.input(4_200, 0.5); // One packet and 40 samples of the next packet in the same callback.
    fake.input(3_960, 0.25);
    for (let i = 1; i <= 5; i++) fake.input(4_080, -i / 8);
    fake.input(2 * 4_080 + 121, -1); // Drop two full packets but keep the packet/phase remainder.
    expect(chunks).toHaveLength(1);
    writes[0]?.resolve();
    await writes[0]?.promise;
    expect(chunks).toHaveLength(2);
    fake.input(3_959, 0.75); // A free slot accepts this packet; one sample straddles the callback boundary.
    for (let i = 1; i <= 7; i++) {
      expect(chunks).toHaveLength(i + 1);
      writes[i]?.resolve();
      await writes[i]?.promise;
    }
    expect(chunks.map(pcm)).toEqual([
      Array(1360).fill(16384),
      [...Array(40).fill(16384), ...Array(1320).fill(8192)],
      ...Array.from({ length: 5 }, (_, i) => Array(1360).fill(-(i + 1) * 4096)),
      [...Array(40).fill(-32768), 5461, ...Array(1319).fill(24575)],
    ]);
  } finally {
    media.close();
  }
});

// spec: UI-1313
test.each(["finish", "mute", "silence", "close"])("Claude manual finish with pending audio: %s", async (outcome) => {
  const fake = mediaFake();
  const client = new FakeClient();
  const base = testHost(client);
  client.connected();
  const writes = Array.from({ length: 3 }, () => ({
    started: Promise.withResolvers<void>(),
    ack: Promise.withResolvers<void>(),
  }));
  const chunks: number[][] = [];
  let finishes = 0;
  client.answers.set("user.call", (raw) => {
    const { method, params } = raw as { method: string; params: { audio: string } };
    if (method === "live.claude.audio") {
      const write = writes[chunks.length];
      chunks.push(pcm(params.audio));
      write?.started.resolve();
      return write?.ack.promise;
    }
    if (method === "live.claude.finish") finishes++;
    if (method === "live.claude.playback") return new Promise(() => {});
    return {};
  });
  const errors: (Error | undefined)[] = [];
  const adapter = await claudeClientMedia((options) => openClaudeMedia(options, fake.browser)).open({
    signal: new AbortController().signal,
    onReady: () => {},
    onError: (error) => errors.push(error),
    onPlayback: () => {},
  });
  const listening: LiveSession = {
    owner: { client: "test", window: 1 },
    backend: "claude",
    phase: "listening",
    context_end: 0,
    transcript: [],
    dictationReady: true,
  };
  try {
    await adapter.connect(base.host, "t1");
    adapter.setSession?.(listening);
    fake.input(4_080, 0.5);
    fake.input(4_080, -0.5);
    fake.input(301, 0.25); // 100 complete samples and one partly accumulated sample at 16 kHz.
    await writes[0]?.started.promise;
    expect(chunks).toHaveLength(1);
    const finish = adapter.finish?.();
    expect(fake.track.enabled).toBe(false);
    expect(fake.track.stopped).toBe(false);
    fake.input(96_000, 0); // Even two seconds of new silence cannot reach the Dictate silence fallback.
    await adapter.finish?.(); // Repeated clicks cannot finish or cut off the drain.
    expect(finishes).toBe(0);
    if (outcome === "finish") {
      writes[0]?.ack.resolve();
      await writes[1]?.started.promise;
      expect(chunks[1]).toEqual(Array(1360).fill(-16384));
      writes[1]?.ack.resolve();
      await writes[2]?.started.promise;
      expect(chunks[2]).toEqual(Array(101).fill(8192)); // No padding, exactly the captured tail.
      expect(finishes).toBe(0);
      writes[2]?.ack.resolve();
      await finish;
      expect(finishes).toBe(1);
      expect(chunks).toHaveLength(3);
      expect(fake.track.enabled).toBe(false);
    } else {
      if (outcome === "mute") adapter.setMuted(true);
      else if (outcome === "silence") adapter.setSession?.({ ...listening, phase: "working", dictationReady: false });
      else adapter.close();
      await finish; // Revocation does not wait for acknowledgement of audio that already left.
      expect(finishes).toBe(0);
      writes[0]?.ack.resolve();
      if (outcome !== "close") {
        adapter.setMuted(false);
        adapter.setSession?.(listening);
        fake.input(4_080, 0.75);
        await writes[1]?.started.promise;
        expect(chunks[1]).toEqual(Array(1360).fill(24575)); // Nothing from the revoked turn leaks into the next.
        writes[1]?.ack.resolve();
      }
      expect(finishes).toBe(0);
    }
    expect(errors).toEqual([]);
  } finally {
    adapter.close();
  }
});

// spec: UI-1313
test("manual finish times out and drops its queue if the outstanding upload never settles", async () => {
  const fake = mediaFake();
  const media = await openClaudeMedia({}, fake.browser);
  const pending = Promise.withResolvers<void>();
  const chunks: string[] = [];
  media.setSink((chunk) => {
    chunks.push(chunk);
    return chunks.length === 1 ? pending.promise : undefined;
  });
  try {
    media.setCaptureEnabled(true);
    fake.input(4_080, 0.5);
    fake.input(6_120, -1);
    const timer = spyOn(globalThis, "setTimeout");
    const finish = media.finishCapture();
    const expire = timer.mock.calls[0]?.[0];
    timer.mockRestore();
    expect(typeof expire).toBe("function");
    expire?.();
    await expect(finish).rejects.toThrow("Timed out sending the last Claude voice audio");
    expect(fake.track.enabled).toBe(false);
    pending.resolve();
    await pending.promise;
    expect(chunks).toHaveLength(1);
  } finally {
    media.close();
  }
});

// spec: UI-1300, UI-183
test.each(["mute", "new sink", "close"])(
  "%s discards queued and partial capture during a pending send",
  async (reason) => {
    const fake = mediaFake();
    const errors: Error[] = [];
    const media = await openClaudeMedia({ onError: (error) => errors.push(error) }, fake.browser);
    const chunks: string[] = [];
    const pending = Promise.withResolvers<void>();
    const record = (chunk: string) => {
      chunks.push(chunk);
    };
    media.setSink((chunk) => {
      record(chunk);
      return chunks.length === 1 ? pending.promise : undefined;
    });
    try {
      media.setCaptureEnabled(true);
      fake.input(4_080, 0.5);
      fake.input(6_120, -1); // A complete packet and a half packet to discard.
      if (reason === "mute") {
        media.setCaptureEnabled(false);
        expect(fake.track.enabled).toBe(false);
        fake.input(8_000, -1);
        media.setCaptureEnabled(true);
      } else if (reason === "new sink") {
        media.setSink(record);
      } else {
        media.close();
      }
      fake.input(4_080, 0.25);
      expect(chunks).toHaveLength(1);
      pending.reject(new Error("Old capture is no longer ready"));
      await pending.promise.catch(() => undefined);
      expect(errors).toEqual([]);
      expect(chunks.map(pcm)).toEqual(
        reason === "close" ? [Array(1360).fill(16384)] : [Array(1360).fill(16384), Array(1360).fill(8192)],
      );
    } finally {
      media.close();
    }
  },
);

// spec: UI-1302, UI-1306
// spec: UI-1310
test.each([
  "claps",
  "broadband burst",
  "steady colored noise",
  "single sine",
  "swept sine",
  "harmonic hum",
  "ringing impact",
  "short harmonic transient",
])("does not interrupt or upload microphone audio for %s", async (kind) => {
  const fake = mediaFake();
  const media = await openClaudeMedia({}, fake.browser);
  const interrupt = spyOn({ interrupt() {} }, "interrupt");
  const sink = spyOn({ send() {} }, "send");
  media.setSink(sink);
  fake.output();
  fake.setRemoteRms(0.04);
  media.setBargeIn(interrupt);
  let seed = 42;
  let colored = 0;
  for (let block = 0; block < 40; block++) {
    fake.input(1_024, (i) => {
      const t = (block * 1_024 + i) / 48_000;
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      const noise = seed / 2 ** 31 - 1;
      colored = 0.88 * colored + 0.12 * noise;
      const phase = 2 * Math.PI * 135 * t;
      switch (kind) {
        case "claps":
          return block % 6 === 0 ? noise * Math.exp(-i / 260) : 0;
        case "broadband burst":
          return block < 12 ? noise : 0;
        case "steady colored noise":
          return colored;
        case "single sine":
          return 0.25 * Math.sin(phase);
        case "swept sine":
          return 0.25 * Math.sin(phase + 2.5 * Math.sin(2 * Math.PI * 3 * t));
        case "short harmonic transient": {
          const age = t - 0.017;
          const chirp = 2 * Math.PI * (135 * age + 600 * age ** 2);
          return age >= 0 && age < 0.08
            ? 0.55 * Math.exp(-age / 0.045) * (Math.sin(chirp) + 0.45 * Math.sin(chirp * 2))
            : 0;
        }
        case "ringing impact":
          return 0.6 * Math.exp(-t / 0.11) * (Math.sin(phase) + 0.5 * Math.sin(phase * 3));
        default:
          return 0.2 * (Math.sin(phase) + 0.5 * Math.sin(phase * 3));
      }
    });
  }
  expect(interrupt).not.toHaveBeenCalled();
  expect(sink).not.toHaveBeenCalled();
  media.close();
});

// spec: UI-1310
test.each([44_100, 48_000])("does not stop playback on one fading harmonic impact at %d Hz", async (rate) => {
  const fake = mediaFake(rate);
  const media = await openClaudeMedia({}, fake.browser);
  const interrupt = spyOn({ interrupt() {} }, "interrupt");
  const sink = spyOn({ send() {} }, "send");
  try {
    media.setSink(sink);
    fake.output();
    fake.setRemoteRms(0.04);
    media.setBargeIn(interrupt);
    for (let block = 0; block < 16; block++) {
      fake.input(1_024, (i) => {
        const age = (block * 1_024 + i) / rate - 0.021;
        if (age < 0 || age >= 0.083) return 0;
        const peak = 0.025;
        const envelope = age < peak ? (age / peak) ** 2 : Math.exp(-(age - peak) / 0.019);
        const phase = 2 * Math.PI * 135 * age;
        return 0.6 * envelope * (Math.sin(phase) + 0.5 * Math.sin(phase * 3));
      });
    }
    expect(interrupt).not.toHaveBeenCalled();
    expect(sink).not.toHaveBeenCalled();
  } finally {
    media.close();
  }
});

// spec: UI-1314
test.each([44_100, 48_000])("stops playback on a brief voiced onset at %d Hz", async (rate) => {
  for (const offsetMs of [0, 7, 14, 21, 28]) {
    const fake = mediaFake(rate);
    const media = await openClaudeMedia({}, fake.browser);
    try {
      const speech = voicedSpeech(rate);
      const onset = Math.round(((120 + offsetMs) * rate) / 1_000);
      const end = onset + Math.round(0.105 * rate);
      let delivered = 0;
      let stoppedAt: number | undefined;
      fake.output();
      fake.setRemoteRms(0.14);
      media.setBargeIn(() => {
        stoppedAt = delivered;
        media.stopPlayback();
      });
      while (delivered < end + 2_048) {
        const start = delivered;
        delivered += 1_024;
        fake.input(1_024, (i) => (start + i >= onset && start + i < end ? speech() : 0));
      }
      expect(stoppedAt).toBeDefined();
      const elapsedMs = (((stoppedAt ?? 0) - onset) * 1_000) / rate;
      expect(elapsedMs).toBeGreaterThanOrEqual(70); // Multiple frames, not an onset peak.
      expect(elapsedMs).toBeLessThanOrEqual(105 + 1_024_000 / rate); // Plus one callback of delivery delay.
      expect(fake.playbacks.map((playback) => playback.stopped)).toEqual([true]);
    } finally {
      media.close();
    }
  }
});

// spec: UI-1310, UI-1314
test.each([44_100, 48_000])("reserves early interruption for clear near-end speech at %d Hz", async (rate) => {
  const cases = [
    { onsetMs: 127, peak: 0.02, voicedMs: 300 }, // Speech-like bleed just above the normal playback floor.
    { onsetMs: 141, peak: 0.02, voicedMs: 300 },
    { onsetMs: 120, peak: 0.03, voicedMs: 70 }, // Too short to fill all three early analysis windows.
  ];
  for (const { onsetMs, peak, voicedMs } of cases) {
    const fake = mediaFake(rate);
    const media = await openClaudeMedia({}, fake.browser);
    const interrupt = spyOn({ interrupt() {} }, "interrupt");
    try {
      fake.output();
      fake.setRemoteRms(0.14);
      media.setBargeIn(interrupt);
      const onset = Math.round((onsetMs * rate) / 1_000);
      const end = onset + Math.round((voicedMs * rate) / 1_000);
      const speech = voicedSpeech(rate, peak);
      for (let start = 0; start < onset + 0.3 * rate; start += 1_024) {
        fake.input(1_024, (i) => (start + i >= onset && start + i < end ? speech() : 0));
      }
      expect(interrupt).not.toHaveBeenCalled();
    } finally {
      media.close();
    }
  }
});

// spec: UI-1302, UI-1306, UI-1310
test.each([44_100, 48_000])(
  "detects near-end speech across a short gap at %d Hz, but not quiet playback bleed",
  async (rate) => {
    const fake = mediaFake(rate);
    const media = await openClaudeMedia({}, fake.browser);
    let interruptions = 0;
    fake.output();
    fake.setRemoteRms(0.25);
    media.setBargeIn(() => {
      interruptions++;
    });
    expect(fake.track.enabled).toBe(true);
    const quiet = voicedSpeech(rate, 0.02); // Below speaker-bleed guard, above bare energy floor.
    for (let i = 0; i < 20; i++) fake.input(1_024, quiet);
    expect(interruptions).toBe(0);
    fake.setRemoteRms(0.14);
    const speech = voicedSpeech(rate, 0.048);
    fake.input(Math.round(rate * 0.06), speech);
    fake.input(Math.round(rate * 0.045), 0);
    expect(interruptions).toBe(0);
    fake.input(Math.round(rate * 0.065), speech); // Neither voiced segment is long enough on its own.
    expect(interruptions).toBe(1);
    for (let i = 0; i < 10; i++) fake.input(1_024, speech);
    expect(interruptions).toBe(1);
    media.close();
  },
);

// spec: UI-1306
test("preserves early voiced frames through delayed detection and readiness, then drains consecutive frames in order", async () => {
  const fake = mediaFake();
  const media = await openClaudeMedia({}, fake.browser);
  const chunks: string[] = [];
  const now = spyOn(performance, "now").mockReturnValue(0);
  const sends: ReturnType<typeof Promise.withResolvers<void>>[] = [];
  try {
    media.setSink((chunk) => {
      chunks.push(chunk);
      const send = Promise.withResolvers<void>();
      sends.push(send);
      return send.promise;
    });
    let interrupted = false;
    media.setBargeIn(() => {
      interrupted = true;
      media.setBargeIn(undefined);
      media.stopPlayback();
    });
    const quiet = voicedSpeech(48_000, 0.006);
    fake.input(4_080, (i) => (i < 6 ? 0.002 : quiet()));
    for (let i = 0; i < 3; i++) fake.input(4_080, quiet);
    expect(interrupted).toBe(false); // The first voiced packet is already 340 ms old.
    const speech = voicedSpeech();
    let triggerPackets = 4;
    while (!interrupted && triggerPackets < 7) {
      triggerPackets++;
      fake.input(4_080, speech);
    }
    expect(interrupted).toBe(true);
    expect(fake.track.enabled).toBe(true);
    const marker = (id: number) => fake.input(4_080, -id / 128);
    for (let i = 1; i <= 10; i++) {
      now.mockReturnValue(i * 85); // Reopening Dictate takes 850 ms, beyond the old entire prefix budget.
      marker(i);
    }
    expect(chunks).toHaveLength(0);
    media.setCaptureEnabled(true);
    expect(chunks).toHaveLength(1);
    const onset = pcm(chunks[0] ?? "");
    expect(onset.slice(0, 2)).toEqual([66, 66]);
    expect(onset.some((value) => value < 0)).toBe(true);
    for (let i = 11; i <= 15; i++) {
      now.mockReturnValue(i * 85);
      marker(i);
      expect(chunks).toHaveLength(i - 10); // Input cannot start a second concurrent upload.
      const pending = sends[i - 11];
      pending?.resolve();
      await pending?.promise;
    }
    const expected = triggerPackets + 15;
    for (let i = 5; i < expected; i++) {
      expect(chunks).toHaveLength(i + 1);
      const pending = sends[i];
      pending?.resolve();
      await pending?.promise;
    }
    expect(chunks.slice(triggerPackets).map((chunk) => pcm(chunk)[0])).toEqual(
      Array.from({ length: 15 }, (_, i) => -(i + 1) * 256),
    );
    expect(chunks).toHaveLength(expected);
  } finally {
    now.mockRestore();
    media.close();
  }
});

// spec: UI-1306
test("keeps the onset when the handoff queue fills and captures again as soon as a slot opens", async () => {
  const fake = mediaFake();
  const media = await openClaudeMedia({}, fake.browser);
  try {
    const chunks: string[] = [];
    const first = Promise.withResolvers<void>();
    media.setSink((chunk) => {
      chunks.push(chunk);
      return chunks.length === 1 ? first.promise : undefined;
    });
    let interrupted = false;
    media.setBargeIn(() => {
      interrupted = true;
    });
    const speech = voicedSpeech();
    for (let i = 0; i < 4 && !interrupted; i++) fake.input(4_080, speech);
    expect(interrupted).toBe(true);
    for (let i = 1; i <= 30; i++) fake.input(4_080, -i / 128);
    expect(chunks).toHaveLength(0);
    media.setCaptureEnabled(true);
    expect(chunks).toHaveLength(1);
    fake.input(4_080, 0.5); // The first upload freed a slot even though its RPC is still pending.
    first.resolve();
    await first.promise;
    expect(chunks.length).toBeGreaterThanOrEqual(24);
    expect(chunks.length).toBeLessThanOrEqual(30);
    const markers = chunks.map((chunk) => pcm(chunk)[0]).filter((sample) => sample !== undefined);
    expect(markers).toContain(-256);
    expect(markers).not.toContain(-30 * 256);
    expect(markers.at(-1)).toBe(16384);
  } finally {
    media.close();
  }
});

// spec: UI-1306
test.each(["discard", "new playback"])("%s clears the prefix before later dictation", async (reason) => {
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
  const speech = voicedSpeech();
  for (let i = 0; i < 10; i++) fake.input(1_024, speech);
  expect(interrupted).toBe(true);
  if (reason === "new playback") media.playOpus(btoa("\xf8\xff\xfe"));
  else media.discardBargeInAudio();
  expect(fake.track.enabled).toBe(false);
  media.setCaptureEnabled(true);
  fake.input(4_080, 0.5);
  expect(chunks.map(pcm)).toEqual([Array(1_360).fill(16384)]);
  media.close();
});

// spec: UI-1306
test.each(["opening", "draining"])("barge-in audio expires while %s even before the timer runs", async (stage) => {
  const fake = mediaFake();
  const media = await openClaudeMedia({}, fake.browser);
  const now = spyOn(performance, "now").mockReturnValue(0);
  const chunks: string[] = [];
  try {
    const pending = Promise.withResolvers<void>();
    media.setSink((chunk) => {
      chunks.push(chunk);
      return stage === "draining" && chunks.length === 1 ? pending.promise : undefined;
    });
    let interrupted = false;
    media.setBargeIn(() => {
      interrupted = true;
    });
    const speech = voicedSpeech();
    for (let i = 0; i < 10; i++) fake.input(1_024, speech);
    expect(interrupted).toBe(true);
    if (stage === "draining") {
      media.setCaptureEnabled(true);
      expect(chunks).toHaveLength(1);
    }
    now.mockReturnValue(2_500);
    pending.resolve();
    await pending.promise;
    expect(chunks).toHaveLength(stage === "draining" ? 1 : 0);
    chunks.length = 0;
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

// spec: UI-1312
test("spoken progress counts only scheduled PCM, exposes duration after decode flush and resets between replies", async () => {
  const fake = mediaFake();
  const media = await openClaudeMedia({}, fake.browser);
  const packet = btoa("\xf8\xff\xfe");
  try {
    media.playOpus(packet);
    expect(media.playbackProgress()).toBeUndefined();
    fake.output(); // 20 ms, starting at 2.03 seconds.
    expect(media.playbackProgress()).toEqual({ elapsedMs: 0 });
    fake.setAudioTime(2.04);
    expect(media.playbackProgress()).toEqual({ elapsedMs: 10 });
    fake.playbacks[0]?.end();
    fake.setAudioTime(3); // More than 900 ms of network starvation.
    media.playOpus(packet);
    fake.output(1_920); // 40 ms of PCM (authoritative over the packet's Opus header).
    expect(media.playbackProgress()).toEqual({ elapsedMs: 20 });
    const flush = fake.deferFlush();
    const drain = media.finishPlayback();
    fake.setAudioTime(3.045);
    expect(media.playbackProgress()).toEqual({ elapsedMs: 35 });
    flush.resolve();
    await flush.promise;
    expect(media.playbackProgress()).toEqual({ elapsedMs: 35, totalMs: 60 });
    fake.playbacks[1]?.end();
    await drain;
    expect(media.playbackProgress()).toEqual({ elapsedMs: 60, totalMs: 60 });

    media.playOpus(packet);
    expect(media.playbackProgress()).toBeUndefined();
    fake.output();
    expect(media.playbackProgress()).toEqual({ elapsedMs: 0 });
    media.stopPlayback();
    expect(media.playbackProgress()).toBeUndefined();
  } finally {
    media.close();
  }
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

// spec: UI-1300
test("drains a fast-delivered long reply while bounding how far ahead audio can be scheduled", async () => {
  const fake = mediaFake();
  const errors: string[] = [];
  const media = await openClaudeMedia({ onError: (error) => errors.push(error.message) }, fake.browser);
  const packet = btoa("\x19\x00\x00"); // Two 60 ms Opus frames; output is supplied by the decoder fake.
  try {
    for (let i = 0; i < 749; i++) {
      media.playOpus(packet);
      expect(fake.output(5_760)).toBe(true);
    }
    expect(errors).toEqual([]);
    expect(fake.playbacks).toHaveLength(749);
    expect(fake.playbacks.at(-1)?.startedAt).toBeCloseTo(91.79);
    media.playOpus(packet);
    expect(fake.output(5_760)).toBe(true);
    expect(errors).toEqual(["Claude voice playback queue is full"]);
    expect(fake.playbacks).toHaveLength(749);

    const drain = media.finishPlayback();
    fake.setAudioTime(91.91);
    for (const playback of fake.playbacks) playback.end();
    await drain;
    expect(media.playbackProgress()).toEqual({ elapsedMs: 89_880, totalMs: 89_880 });
  } finally {
    media.close();
  }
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
