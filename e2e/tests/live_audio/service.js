// The realtime voice service of `live_audio.rs` (UI-532, UI-533), inside the page: when the window applies omp's SDP answer,
// it gets the answer of a WebRTC peer of its own instead, which plays a recorded realtime voice (`voice.ogg`, its own
// level) and sends `oai-events` messages in the order and spacing of a real call: unasked talk right after the
// context appends, the user's first words over it, then the answer. What reaches the speakers is measured at the
// page's `AudioContext.destination` and at its media elements, every 20 ms, in `window.__liveAudio`, with the
// page's vibrations and the live panel's status.
// arguments[0]: voice.ogg in base64.

const voiceBytes = Uint8Array.from(atob(arguments[0]), (c) => c.charCodeAt(0));
const audio = { marks: {}, levels: [], vibrations: [], done: false, error: null };
window.__liveAudio = audio;
navigator.vibrate = (pattern) => {
  audio.vibrations.push(pattern);
  return true;
};

// The speakers: every node the page connects to its destination is tapped, and every media element it makes.
const taps = [];
const nativeConnect = AudioNode.prototype.connect;
AudioNode.prototype.connect = function (...args) {
  if (args[0] instanceof AudioDestinationNode) {
    const tap = this.context.createAnalyser();
    tap.fftSize = 1024;
    nativeConnect.call(this, tap);
    taps.push(tap);
  }
  return nativeConnect.apply(this, args);
};
const elements = [];
const NativeAudio = window.Audio;
window.Audio = function (...args) {
  const element = new NativeAudio(...args);
  elements.push(element);
  return element;
};
const samples = new Float32Array(1024);
const mix = new Float32Array(1024);
setInterval(() => {
  // The destination plays the sum of what reaches it.
  mix.fill(0);
  for (const tap of taps) {
    tap.getFloatTimeDomainData(samples);
    for (let i = 0; i < mix.length; i++) {
      mix[i] += samples[i];
    }
  }
  let sum = 0;
  let peak = 0;
  for (const value of mix) {
    sum += value * value;
    peak = Math.max(peak, Math.abs(value));
  }
  const rms = Math.sqrt(sum / mix.length);
  const element = elements.some((e) => e.srcObject !== null && !e.muted && !e.paused);
  const status = document.querySelector("[data-testid=live-panel]")?.getAttribute("data-status") ?? null;
  audio.levels.push([performance.now(), rms, peak, element, status]);
}, 20);

/** Resolves once `peer` gathered its ICE candidates, so its description carries them all (no trickle). */
function gathered(peer) {
  const { promise, resolve } = Promise.withResolvers();
  if (peer.iceGatheringState === "complete") {
    resolve();
  } else {
    peer.addEventListener("icegatheringstatechange", () => {
      if (peer.iceGatheringState === "complete") {
        resolve();
      }
    });
  }
  return promise;
}

const turn = (id, role, transcript) => ({ id, role, transcript });
const item = (kind, text) => ({ id: `item_${Math.random().toString(36).slice(2)}`, type: kind, text });
/** A real call's events (ms after the first context append); `voice`/`silence` start and stop the voice's audio. */
const TIMELINE = [
  [800, "voice"],
  [800, { type: "output_transcript.added", item: item("output_transcript", " Mm-hmm.") }],
  [800, { type: "turn.created", turn: turn("turn_unasked", "assistant", " Mm-hmm.") }],
  [900, { type: "output_transcript.added", item: item("output_transcript", " I'm omfp's voice,") }],
  [1500, { type: "input_transcript.added", item: item("input_transcript", " Ciao") }],
  [1500, { type: "turn.created", turn: turn("turn_user", "user", " Ciao") }],
  [1580, { type: "turn.done", turn: turn("turn_unasked", "assistant", " Mm-hmm. I'm omfp's voice,") }],
  // The voice's audio plays out a little after its turn ended.
  [1900, "silence"],
  [2000, { type: "input_transcript.added", item: item("input_transcript", ", quanto fa due più due") }],
  [3000, "answer"],
  [3000, { type: "output_transcript.added", item: item("output_transcript", " Ciao! Due") }],
  [3400, { type: "turn.done", turn: turn("turn_user", "user", " Ciao, quanto fa due più due") }],
  [3400, { type: "turn.created", turn: turn("turn_answer", "assistant", " Ciao! Due") }],
  [3600, { type: "output_transcript.added", item: item("output_transcript", " più due fa quattro.") }],
  [6800, { type: "turn.done", turn: turn("turn_answer", "assistant", " Ciao! Due più due fa quattro.") }],
  [7000, "end"],
];

/** The service's half of the call for the window's `peer`: its answer, once it gathered its candidates. */
async function serve(peer) {
  peer.addEventListener("connectionstatechange", () => {
    if (peer.connectionState === "connected") {
      audio.marks.connected ??= performance.now();
    }
  });
  const context = new AudioContext();
  await context.resume();
  const voice = await context.decodeAudioData(voiceBytes.buffer);
  const output = context.createMediaStreamDestination();
  const service = new RTCPeerConnection();
  service.addTrack(output.stream.getAudioTracks()[0], output.stream);
  let playing = null;
  const play = () => {
    playing?.stop();
    playing = context.createBufferSource();
    playing.buffer = voice;
    playing.connect(output);
    playing.start();
  };
  service.addEventListener("datachannel", ({ channel }) => {
    channel.addEventListener("message", ({ data }) => {
      if (audio.marks.appended !== undefined || JSON.parse(data).type !== "session.context.append") {
        return;
      }
      audio.marks.appended = performance.now();
      for (const [at, step] of TIMELINE) {
        setTimeout(() => {
          if (step === "voice") {
            play();
          } else if (step === "silence") {
            playing?.stop();
          } else if (step === "answer") {
            audio.marks.answer = performance.now();
            play();
          } else if (step === "end") {
            audio.marks.end = performance.now();
            audio.done = true;
          } else {
            channel.send(JSON.stringify(step));
          }
        }, at);
      }
    });
  });
  await gathered(peer);
  await service.setRemoteDescription(peer.localDescription);
  await service.setLocalDescription(await service.createAnswer());
  await gathered(service);
  return service.localDescription;
}

const nativeSetRemote = RTCPeerConnection.prototype.setRemoteDescription;
RTCPeerConnection.prototype.setRemoteDescription = async function (description) {
  if (description?.type !== "answer") {
    return nativeSetRemote.call(this, description);
  }
  try {
    return await nativeSetRemote.call(this, await serve(this));
  } catch (error) {
    audio.error = String(error);
    throw error;
  }
};
