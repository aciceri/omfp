/** L1: the browser's prepared call sends silence until the call takes the microphone (UI-531, UI-533). */

import { afterEach, expect, test } from "bun:test";
import { browserLiveMedia } from "../../../src/live/window/media.ts";

const restore: (() => void)[] = [];
afterEach(() => {
  for (const reset of restore.splice(0).reverse()) {
    reset();
  }
});

function stub(key: string, value: unknown): void {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  restore.push(() => {
    if (descriptor === undefined) {
      Reflect.deleteProperty(globalThis, key);
    } else {
      Object.defineProperty(globalThis, key, descriptor);
    }
  });
}

class Track {
  enabled = true;
  stopped = false;
  stop() {
    this.stopped = true;
  }
}

class Stream {
  readonly track = new Track();
  getTracks() {
    return [this.track];
  }
  getAudioTracks() {
    return this.getTracks();
  }
}

class Node {
  readonly inputs: Node[] = [];
  readonly gain = {
    value: 1,
    setValueAtTime() {},
    linearRampToValueAtTime() {},
    exponentialRampToValueAtTime() {},
  };
  connect(node: Node) {
    node.inputs.push(this);
    return node;
  }
  disconnect() {}
}

function browser(state = "running", withWorklet = false) {
  const mic = Promise.withResolvers<Stream>();
  const synthetic = new Stream();
  const gains: Node[] = [];
  const compressors: Node[] = [];
  const messages: unknown[] = [];
  class Worklet extends Node {
    readonly port = { postMessage: (value: unknown) => messages.push(value), close() {} };
  }
  stub("AudioWorkletNode", withWorklet ? Worklet : undefined);
  const oscillators: { started: boolean; stopped: boolean }[] = [];
  const calls = { microphone: 0, wake: 0, release: 0, context: 0, resume: 0, closeContext: 0 };
  const audio = {
    muted: false,
    srcObject: null,
    heard: false,
    paused: false,
    async play() {
      this.heard ||= !this.muted;
    },
    pause() {
      this.paused = true;
    },
  };
  const events = Object.assign(new EventTarget(), { readyState: "connecting", close() {} });
  const peer = Object.assign(new EventTarget(), {
    connectionState: "new",
    localDescription: { sdp: "offer" },
    closed: false,
    offeredTrack: undefined as Track | undefined,
    replacedTrack: undefined as Track | undefined,
    enabledOnReplace: undefined as boolean | undefined,
    createDataChannel: () => events,
    async createOffer() {},
    async setLocalDescription() {},
    addTransceiver(track: Track) {
      this.offeredTrack = track;
      return {
        sender: {
          replaceTrack: async (replacement: Track) => {
            this.replacedTrack = replacement;
            this.enabledOnReplace = replacement.enabled;
          },
        },
      };
    },
    close() {
      this.closed = true;
    },
  });
  const destination = Object.assign(new Node(), { stream: synthetic });
  function fakePeer() {
    return peer;
  }
  function fakeAudio() {
    return audio;
  }
  stub("RTCPeerConnection", fakePeer);
  stub("Audio", fakeAudio);
  stub(
    "AudioContext",
    class extends EventTarget {
      readonly state = state;
      readonly destination = new Node();
      readonly audioWorklet = { async addModule() {} };
      constructor() {
        super();
        calls.context++;
      }
      async resume() {
        calls.resume++;
      }
      async close() {
        calls.closeContext++;
      }
      createGain() {
        const node = new Node();
        gains.push(node);
        return node;
      }
      createDynamicsCompressor() {
        const param = () => ({ value: 0 });
        const node = Object.assign(new Node(), {
          threshold: param(),
          knee: param(),
          ratio: param(),
          attack: param(),
          release: param(),
        });
        compressors.push(node);
        return node;
      }
      createOscillator() {
        const node = Object.assign(new Node(), {
          frequency: { value: 0 },
          started: false,
          stopped: false,
          start() {
            this.started = true;
          },
          stop() {
            this.stopped = true;
          },
        });
        oscillators.push(node);
        return node;
      }
      createMediaStreamDestination() {
        return destination;
      }
      createMediaStreamSource() {
        return new Node();
      }
      createAnalyser() {
        return Object.assign(new Node(), { frequencyBinCount: 512 });
      }
    },
  );
  stub("navigator", {
    mediaDevices: {
      getUserMedia() {
        calls.microphone++;
        return mic.promise;
      },
    },
    wakeLock: {
      async request() {
        calls.wake++;
        return {
          released: false,
          async release() {
            calls.release++;
          },
        };
      },
    },
  });
  stub("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  return { mic, synthetic, gains, compressors, messages, oscillators, destination, calls, audio, peer, events };
}

// spec: UI-1605, UI-1609
test("cold startup feeds a buffered track and releases it after context and the data channel are ready", async () => {
  const { mic, synthetic, gains, compressors, calls, messages, peer, events } = browser("running", true);
  const opening = browserLiveMedia().open(() => {});
  expect(calls.microphone).toBe(1);
  const microphone = new Stream();
  mic.resolve(microphone);
  const link = await opening;
  try {
    expect(peer.offeredTrack === synthetic.track).toBe(true);
    expect(microphone.track.enabled).toBe(true);
    const makeup = gains.find((node) => node.gain.value > 1 && node.gain.value < 2);
    expect(makeup?.gain.value).toBeCloseTo(1.4125);
    expect(makeup?.inputs[0] === compressors[0]).toBe(true);
    expect(compressors[1]?.inputs[0] === makeup).toBe(true);
    link.ready();
    link.context([]);
    expect(messages).toEqual([]);
    events.readyState = "open";
    events.dispatchEvent(new Event("open"));
    expect(messages).toEqual(["ready"]);
    link.setMuted(true);
    expect(messages).toEqual(["ready", true]);
    expect(synthetic.track.enabled).toBe(false);
  } finally {
    link.close();
  }
  expect(microphone.track.stopped).toBe(true);
  expect(synthetic.track.stopped).toBe(true);
});

// spec: UI-1607
test("a suspended audio clock aborts prewarm without asking for a microphone", async () => {
  const { calls, peer } = browser("suspended");
  await expect(browserLiveMedia().prepare(() => {})).rejects.toThrow("silent audio source");
  expect(calls.microphone).toBe(0);
  expect(peer.closed).toBe(true);
});

// spec: UI-1607, UI-531, UI-533
test("prepare negotiates a silent track; attach swaps in a disabled mic until ready", async () => {
  const { mic, synthetic, gains, oscillators, destination, calls, audio, peer, events } = browser();
  const preparing = browserLiveMedia().prepare(() => {});
  expect(calls.context).toBe(1);
  expect(calls.resume).toBe(1);
  const link = await preparing;
  expect(calls.microphone).toBe(0);
  expect(calls.wake).toBe(0);
  expect(peer.offeredTrack === synthetic.track).toBe(true);
  expect(destination.inputs[0]?.gain.value).toBe(0);
  expect(oscillators[0]?.started).toBe(true);

  peer.dispatchEvent(Object.assign(new Event("track"), { streams: [new Stream()] }));
  expect(audio.muted).toBe(true);
  expect(audio.heard).toBe(false);
  const remoteGate = gains.find((node) => node !== destination.inputs[0]);
  expect(remoteGate?.gain.value).toBe(0);
  link.ready();
  expect(oscillators).toHaveLength(1);
  expect(link.readyToActivate()).toBe(false);
  let settled = false;
  const ready = link.waitUntilReady().then(() => {
    settled = true;
  });
  peer.connectionState = "connected";
  peer.dispatchEvent(new Event("connectionstatechange"));
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(link.readyToActivate()).toBe(false);
  events.readyState = "open";
  events.dispatchEvent(new Event("open"));
  await ready;
  expect(link.readyToActivate()).toBe(true);

  const attaching = link.attach();
  expect(calls.microphone).toBe(1);
  expect(calls.wake).toBe(0);
  const microphone = new Stream();
  mic.resolve(microphone);
  await attaching;
  expect(peer.replacedTrack === microphone.track).toBe(true);
  expect(peer.enabledOnReplace).toBe(false);
  link.setMuted(false);
  expect(microphone.track.enabled).toBe(false);
  expect(audio.muted).toBe(true);
  expect(calls.wake).toBe(1);
  expect(synthetic.track.stopped).toBe(true);
  expect(oscillators[0]?.stopped).toBe(true);
  expect(oscillators).toHaveLength(1);
  link.ready();
  expect(microphone.track.enabled).toBe(true);
  expect(audio.muted).toBe(true); // Once Web Audio runs, only the gain path plays back.
  expect(remoteGate?.gain.value).toBe(1);
  expect(oscillators).toHaveLength(3);
  link.close();
  expect(microphone.track.stopped).toBe(true);
  expect(calls.release).toBe(1);
});

// spec: UI-1607, UI-531
test("closing during permission frees the prepared transport and stops a late microphone", async () => {
  const { mic, synthetic, calls, audio, peer, events } = browser();
  const link = await browserLiveMedia().prepare(() => {});
  peer.connectionState = "connected";
  events.readyState = "open";
  const attaching = link.attach();
  const cancelled = attaching.catch((error: unknown) => error);
  link.close();
  link.close();
  expect(peer.closed).toBe(true);
  expect(audio.paused).toBe(true);
  expect(calls.closeContext).toBe(1);
  expect(synthetic.track.stopped).toBe(true);
  expect(link.readyToActivate()).toBe(false);
  const microphone = new Stream();
  mic.resolve(microphone);
  const error = await cancelled;
  expect(error instanceof DOMException && error.name).toBe("AbortError");
  expect(microphone.track.stopped).toBe(true);
  expect(peer.replacedTrack).toBeUndefined();
  expect(calls.wake).toBe(0);
});

// spec: UI-1607
test("waiting for a prepared transport rejects when the data channel closes", async () => {
  const { peer, events } = browser();
  const link = await browserLiveMedia().prepare(() => {});
  try {
    peer.connectionState = "connected";
    const waiting = link.waitUntilReady().catch((error: unknown) => error);
    events.readyState = "closed";
    events.dispatchEvent(new Event("close"));
    const error = await waiting;
    expect(error instanceof Error && error.name).toBe("LiveOpenError");
  } finally {
    link.close();
  }
});

// spec: UI-1607
test("waiting for a prepared transport rejects when its link is cancelled", async () => {
  browser();
  const link = await browserLiveMedia().prepare(() => {});
  const waiting = link.waitUntilReady().catch((error: unknown) => error);
  link.close();
  const error = await waiting;
  expect(error instanceof DOMException && error.name).toBe("AbortError");
});

// spec: UI-531
test("cold open requests the microphone immediately and negotiates with it enabled", async () => {
  const { mic, calls, peer } = browser();
  const opening = browserLiveMedia().open(() => {});
  expect(calls.microphone).toBe(1);
  const microphone = new Stream();
  mic.resolve(microphone);
  const link = await opening;
  try {
    expect(peer.offeredTrack === microphone.track).toBe(true);
    expect(microphone.track.enabled).toBe(true);
    expect(calls.wake).toBe(1);
  } finally {
    link.close();
  }
  expect(microphone.track.stopped).toBe(true);
});
