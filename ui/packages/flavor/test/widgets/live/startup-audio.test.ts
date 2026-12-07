/** Tests the samples heard by the live peer during and after microphone startup (UI-1605). */

import { describe, expect, test } from "bun:test";
import { createStartupAudio } from "../../../src/live/window/startup-audio.ts";

/** Ten milliseconds of a constant signal, so each output block's first sample identifies the input. */
function fixture() {
  const audio = createStartupAudio(1000);
  const input = new Float32Array(10);
  const output = new Float32Array(10);
  return {
    ready: audio.ready,
    mute: audio.mute,
    frame(value: number) {
      input.fill(value);
      output.fill(1);
      audio.render(input, output);
      return output[0];
    },
    frames(count: number, value: number) {
      return Array.from({ length: count }, () => this.frame(value));
    },
  };
}

describe("live microphone startup audio", () => {
  // spec: UI-1605
  test("starts with silence and preserves the first soft sounds and speech in order", () => {
    const audio = fixture();
    expect(audio.frames(16, 0.003)).toEqual(Array(16).fill(0));
    expect(audio.frame(0.125)).toBe(0);
    expect(audio.frame(0.25)).toBe(0);
    expect(audio.frame(0.5)).toBe(0);
    audio.ready();
    const sent = audio.frames(24, 0);
    expect(sent[0]).toBeCloseTo(0.003);
    expect(sent.filter((sample) => (sample ?? 0) > 0.01)).toEqual([0.125, 0.25, 0.5]);
  });

  // spec: UI-1605
  test("a ready peer still hears no microphone input until speech is detected", () => {
    const audio = fixture();
    audio.ready();
    expect(audio.frames(30, 0.003)).toEqual(Array(30).fill(0));
    expect(audio.frame(0.125)).toBe(0); // a transient by itself isn't enough
    expect(audio.frames(30, 0.003)).toEqual(Array(30).fill(0));
    audio.frames(2, 0.25);
    expect(audio.frames(24, 0).filter((sample) => (sample ?? 0) > 0.01)).toEqual([0.25, 0.25]);
  });

  // spec: UI-1605
  test("long startup keeps only three seconds and drops delay during subsequent silence", () => {
    const audio = fixture();
    audio.frames(300, 0.125);
    audio.frames(300, 0.25);
    audio.ready();
    expect(audio.frames(300, 0)).toEqual(Array(300).fill(0.25));
    audio.frames(30, 0);
    expect(audio.frame(0.5)).toBe(0.5);
  });

  // spec: UI-1605
  test("ships an early utterance after a long quiet connect and keeps new speech in order", () => {
    const audio = fixture();
    audio.frames(3, 0.125);
    expect(audio.frames(400, 0)).toEqual(Array(400).fill(0));
    audio.ready();
    const sent = [...audio.frames(3, 0.25), ...audio.frames(40, 0)];
    expect(sent.filter((sample) => (sample ?? 0) > 0.01)).toEqual([0.125, 0.125, 0.125, 0.25, 0.25, 0.25]);
  });

  // spec: UI-1605
  test("muting clears unsent speech and never releases samples captured while muted", () => {
    const audio = fixture();
    audio.frames(30, 0.125);
    audio.mute(true);
    audio.ready();
    expect(audio.frames(30, 0.25)).toEqual(Array(30).fill(0));
    audio.mute(false);
    expect(audio.frames(30, 0)).toEqual(Array(30).fill(0));
    expect(audio.frames(2, 0.5)).toEqual([0, 0]);
    expect(audio.frames(24, 0).filter((sample) => (sample ?? 0) > 0.01)).toEqual([0.5, 0.5]);
  });
});
