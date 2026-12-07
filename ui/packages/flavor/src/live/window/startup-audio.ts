/** The microphone's in-memory startup buffer, rendered on the audio thread (UI-1605). */

/** The same sample logic runs in the worklet and in tests without browser audio devices. */
export function createStartupAudio(rate: number) {
  const ring = new Float32Array(Math.floor(3 * rate));
  const preRoll = Math.floor(0.15 * rate);
  const onset = Math.ceil(0.018 * rate);
  const tail = Math.ceil(0.2 * rate);
  let head = 0;
  let length = 0;
  let loud = 0;
  let quiet = 0;
  let spoken = false;
  let ready = false;
  let muted = false;
  let through = false;

  function drop(count: number) {
    head = (head + count) % ring.length;
    length -= count;
  }

  return {
    ready() {
      ready = true;
    },
    mute(value: boolean) {
      muted = value;
      if (value) {
        ring.fill(0);
        head = length = loud = quiet = 0;
        spoken = false;
      }
    },
    render(input: Float32Array | undefined, output: Float32Array) {
      if (muted || input === undefined) {
        output.fill(0);
        return;
      }
      if (through) {
        output.set(input);
        return;
      }
      let energy = 0;
      for (const sample of input) energy += sample * sample;
      // A deliberately simple onset gate, not a second turn detector. Keep a little audio before the trigger.
      if (energy >= 0.008 ** 2 * input.length) {
        loud += input.length;
        quiet = 0;
        if (loud >= onset) spoken = true;
      } else {
        loud = 0;
        if (spoken) quiet += input.length;
      }

      // In steady playback the buffer shrinks when there is a long enough quiet gap. Do not accumulate silence
      // while signaling, nor resume permanently delayed after an early utterance.
      output.fill(0);
      let sent = 0;
      if (ready && spoken) {
        sent = Math.min(length, output.length);
        for (let i = 0; i < sent; i++) output[i] = ring[(head + i) % ring.length] ?? 0;
        drop(sent);
      }
      if (!spoken || quiet <= tail) {
        // If playback has caught up during speech, fill the rest of this output block directly, not one block late.
        const direct = ready && spoken ? Math.min(input.length, output.length - sent) : 0;
        for (let i = 0; i < direct; i++) output[sent + i] = input[i] ?? 0;
        const limit = spoken ? ring.length : preRoll;
        const first = Math.max(direct, input.length - limit);
        drop(Math.max(0, length + input.length - first - limit));
        for (let i = first; i < input.length; i++) ring[(head + length++) % ring.length] = input[i] ?? 0;
      }
      if (ready && spoken && length === 0) {
        through = true;
        ring.fill(0);
      }
    },
  };
}

const PROCESSOR = "omfp-live-startup";

// These globals exist only in the audio worklet's realm and are not part of TypeScript's DOM or worker libs.
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

if (typeof registerProcessor === "function") {
  registerProcessor(
    PROCESSOR,
    class extends AudioWorkletProcessor {
      readonly #buffer = createStartupAudio(sampleRate);

      constructor() {
        super();
        this.port.onmessage = ({ data }: MessageEvent<unknown>) => {
          if (data === "ready") this.#buffer.ready();
          else if (typeof data === "boolean") this.#buffer.mute(data);
        };
      }

      override process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
        const output = outputs[0]?.[0];
        if (output !== undefined) this.#buffer.render(inputs[0]?.[0], output);
        return true;
      }
    },
  );
}

/** Load in parallel with microphone permission. No worklet or failed module load leaves the native track in use. */
export async function loadStartupAudio(context: AudioContext): Promise<boolean> {
  if (typeof AudioWorkletNode !== "function" || context.audioWorklet === undefined) return false;
  try {
    // The widget host serves each file as its own same-origin ES module, not a bundle with window-only imports.
    await context.audioWorklet.addModule(import.meta.url);
    return true;
  } catch {
    return false;
  }
}

export function startupAudioNode(context: AudioContext): AudioWorkletNode {
  return new AudioWorkletNode(context, PROCESSOR, {
    channelCount: 1,
    channelCountMode: "explicit",
    outputChannelCount: [1],
  });
}
