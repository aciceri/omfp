/** Local Claude barge-in: look for changing, voiced sound after browser echo cancellation (UI-1310, UI-1314). */

const DETECTOR_RATE = 4_000;
const FRAME_MS = 30;
const FRAME_SAMPLES = (DETECTOR_RATE * FRAME_MS) / 1_000;
const HOP_MS = FRAME_MS / 2;
const HOP_SAMPLES = FRAME_SAMPLES / 2;
const MIN_LAG = 9; // about 440 Hz
const MAX_LAG = 57; // about 70 Hz, with two periods in each frame
const SPEAKER_LEAK = 0.075;
const LANES = 2;
const HISTORY = 9 * LANES; // 270 ms per lane, independent of Web Audio callback size.

/**
 * A conservative heuristic, not speech recognition or a second echo canceller. First guard against
 * background and speaker leakage by level; only then look for several periodic, non-sinusoidal frames.
 * Stagger the windows by half a frame to reduce onset alignment delay, but count evidence only within
 * one lane of non-overlapping frames. Three consecutive frames with energy in both halves can interrupt
 * early if they show movement without a fade and clear a higher playback leakage floor. A frame need
 * not be completely voiced. Otherwise use four frames across short gaps such as unvoiced consonants.
 * Whispered speech can be missed; other voices and some music can still sound like speech.
 */
export class ClaudeBargeIn {
  readonly #highPass: number;
  readonly #lowPass: number;
  readonly #rate: number;
  readonly #samples = new Float32Array(FRAME_SAMPLES);
  readonly #correlation = new Float32Array(MAX_LAG + 2);
  readonly #periods = new Float32Array(HISTORY);
  readonly #levels = new Float32Array(HISTORY);
  readonly #filled = new Uint8Array(HISTORY);
  #historyIndex = 0;
  #position = 0;
  #phase = 0;
  #low = 0;
  #band = 0;
  #noise = 0.003;
  #speaker = 0;

  constructor(rate: number) {
    this.#rate = rate;
    this.#highPass = 1 - Math.exp((-2 * Math.PI * 80) / rate);
    this.#lowPass = 1 - Math.exp((-2 * Math.PI * 1_450) / rate);
  }

  /** Erase the local scratch frame when the detector is disarmed or consumed. */
  clear(): void {
    this.#samples.fill(0);
  }

  speech(input: Float32Array, speakerRms: number): boolean {
    for (const sample of input) {
      this.#low += this.#highPass * (sample - this.#low);
      this.#band += this.#lowPass * (sample - this.#low - this.#band);
      this.#phase += DETECTOR_RATE;
      if (this.#phase < this.#rate) continue;
      this.#phase -= this.#rate;
      this.#samples[this.#position++] = this.#band;
      if (this.#position < FRAME_SAMPLES) continue;
      const voiced = this.#evaluateFrame(speakerRms);
      this.#samples.copyWithin(0, HOP_SAMPLES);
      this.#position = HOP_SAMPLES;
      if (voiced) return true;
    }
    return false;
  }

  #evaluateFrame(speakerRms: number): boolean {
    this.#speaker = Math.max(speakerRms, this.#speaker * Math.exp(-HOP_MS / 100));
    let first = 0;
    let last = 0;
    for (let i = 0; i < HOP_SAMPLES; i++) {
      first += (this.#samples[i] ?? 0) ** 2;
      last += (this.#samples[i + HOP_SAMPLES] ?? 0) ** 2;
    }
    const rms = Math.sqrt((first + last) / FRAME_SAMPLES);
    const speakerFloor = this.#speaker * SPEAKER_LEAK;
    const threshold = Math.max(0.009, this.#noise * 2.7, speakerFloor);
    const period = rms > threshold ? this.#pitchPeriod() : 0;
    if (!period && rms < this.#noise * 2) this.#noise += (rms - this.#noise) * (1 - Math.exp(-HOP_MS / 350));
    this.#periods[this.#historyIndex] = period;
    this.#levels[this.#historyIndex] = rms;
    // Normalized pitch can score a partially silent frame highly. For the early path, require
    // level above the floor in both halves, with extra headroom for residual playback and no more
    // than a twofold RMS difference between the halves.
    const earlyFloor = Math.max(threshold, speakerFloor * 1.5);
    this.#filled[this.#historyIndex] = Number(
      Math.min(first, last) > Math.max(earlyFloor ** 2 * HOP_SAMPLES, Math.max(first, last) * 0.25),
    );
    this.#historyIndex = (this.#historyIndex + 1) % HISTORY;
    if (!period) return false;

    let voiced = 0;
    let gap = 0;
    let shortest = period;
    let longest = period;
    let loudest = rms;
    let recentPeak = rms;
    let risingEnvelope = false;
    let filled = true;
    for (let i = 0; i < HISTORY; i += LANES) {
      const slot = (this.#historyIndex + HISTORY - 1 - i) % HISTORY;
      const lag = this.#periods[slot] ?? 0;
      if (!lag) {
        if (++gap > 2) break;
        continue;
      }
      gap = 0;
      voiced++;
      filled &&= this.#filled[slot] === 1;
      shortest = Math.min(shortest, lag);
      longest = Math.max(longest, lag);
      const level = this.#levels[slot] ?? 0;
      // Walking backward: a later frame must be louder, not simply a struck object ringing down.
      risingEnvelope ||= loudest > level * 1.6;
      loudest = Math.max(loudest, level);
      const contiguous = i === (voiced - 1) * LANES;
      if (contiguous) recentPeak = loudest;
      const moving = longest > shortest * 1.07 || risingEnvelope;
      // Compare against the current run's peak, not its first frame. Even the slower path should
      // ignore a run in deep decay; a gap starts a fresh peak so a new onset can still interrupt.
      const early = i === 2 * LANES && voiced === 3 && filled && rms >= recentPeak * 0.75;
      const sustained = voiced >= 4 && rms >= recentPeak * 0.25;
      if (moving && (early || sustained)) return true;
    }
    return false;
  }

  #pitchPeriod(): number {
    const samples = this.#samples;
    // The second difference of a single sine is a scaled copy of itself. Reject narrow tones (including
    // gently changing pitch) before looking for repetitions; voiced speech tends to contain harmonics.
    let energy = 0;
    let differenceEnergy = 0;
    let cross = 0;
    for (let i = 1; i < FRAME_SAMPLES - 1; i++) {
      const x = samples[i] ?? 0;
      const difference = (samples[i - 1] ?? 0) - 2 * x + (samples[i + 1] ?? 0);
      energy += x * x;
      differenceEnergy += difference * difference;
      cross += x * difference;
    }
    if (cross * cross >= 0.96 * energy * differenceEnergy) return 0;

    const scores = this.#correlation;
    let best = 0.76;
    for (let lag = MIN_LAG - 1; lag <= MAX_LAG + 1; lag++) {
      let left = 0;
      let right = 0;
      let product = 0;
      for (let i = lag; i < FRAME_SAMPLES; i++) {
        const a = samples[i] ?? 0;
        const b = samples[i - lag] ?? 0;
        left += a * a;
        right += b * b;
        product += a * b;
      }
      const score = left && right ? product / Math.sqrt(left * right) : 0;
      scores[lag] = score;
      if (lag >= MIN_LAG && lag <= MAX_LAG) best = Math.max(best, score);
    }
    // Favor the first strong local maximum over its multiples, and interpolate between adjacent lags so
    // quantization isn't mistaken for pitch movement (especially for higher voices).
    for (let lag = MIN_LAG; lag <= MAX_LAG; lag++) {
      const before = scores[lag - 1] ?? 0;
      const here = scores[lag] ?? 0;
      const after = scores[lag + 1] ?? 0;
      if (here >= Math.max(0.7, best * 0.9) && here > before && here >= after) {
        return lag + (before - after) / (2 * (before + after - 2 * here));
      }
    }
    return 0;
  }
}
