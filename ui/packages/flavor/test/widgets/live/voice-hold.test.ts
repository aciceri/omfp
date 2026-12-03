/** L1: the voice's audio stays silent from the first context append until it answers the user (UI-533). */

import { describe, expect, test } from "bun:test";
import { VoiceHold, voicePlayback } from "../../../src/live/window/media.ts";

/** A hold whose playback the test reads, as `openPeer` drives the media element and the gain. */
function playback(running: boolean) {
  const applied: { elementMuted: boolean; gate: 0 | 1 }[] = [];
  const hold = new VoiceHold(() => applied.push(voicePlayback(hold.held, running)));
  const send = (event: object) => hold.message(JSON.stringify(event));
  return { hold, send, applied, last: () => applied.at(-1) };
}

const userSpeaks = { type: "input_transcript.added", item: { text: " Ciao" } };
const voiceSays = { type: "output_transcript.added", item: { text: " Ciao!" } };
const turn = (type: "turn.created" | "turn.done", id: string, role: "user" | "assistant") => ({
  type,
  turn: { id, role, transcript: "" },
});

describe("the voice's startup hold", () => {
  // spec: UI-533
  test("both playback paths go silent at the first append and come back when the voice answers", () => {
    // The audio context runs: Web Audio plays, the element stays muted.
    const web = playback(true);
    web.hold.apply();
    expect(web.last()).toEqual({ elementMuted: true, gate: 1 });
    web.hold.start();
    expect(web.last()).toEqual({ elementMuted: true, gate: 0 });
    web.send(userSpeaks);
    expect(web.hold.held).toBe(true);
    web.send(voiceSays);
    expect(web.last()).toEqual({ elementMuted: true, gate: 1 });

    // The context waits for a user activation: the element plays, unless held.
    const element = playback(false);
    element.hold.start();
    expect(element.last()).toEqual({ elementMuted: true, gate: 0 });
    element.send(userSpeaks);
    element.send(turn("turn.created", "answer", "assistant"));
    expect(element.last()).toEqual({ elementMuted: false, gate: 1 });
  });

  // spec: UI-533
  test("unasked talk stays silent, also over the user's first words, until its turn ends", () => {
    const { hold, send, applied, last } = playback(true);
    hold.start();
    // Talk right after the appends, before the user said anything.
    send(turn("turn.created", "unasked", "assistant"));
    send({ type: "output_transcript.added", item: { text: " Mm-hmm." } });
    for (const message of [
      JSON.stringify({ type: "session.context.appended" }),
      JSON.stringify({ text: "input_transcript.added" }),
      "not json input_transcript.added",
      new ArrayBuffer(4),
    ]) {
      hold.message(message);
    }
    // The user speaks over it: what the voice still says of that turn is no answer.
    send(userSpeaks);
    send(turn("turn.created", "user", "user"));
    send({ type: "output_transcript.added", item: { text: " I'm omfp's voice," } });
    expect(hold.held).toBe(true);
    send(turn("turn.done", "unasked", "assistant"));
    expect(hold.held).toBe(true);
    expect(last()).toEqual({ elementMuted: true, gate: 0 });

    send(voiceSays);
    expect(hold.held).toBe(false);
    expect(last()).toEqual({ elementMuted: true, gate: 1 });
    const count = applied.length;
    send(userSpeaks);
    send(voiceSays);
    expect(applied.length).toBe(count);
  });

  // spec: UI-533
  test("the end of the user's turn hands the voice the floor, even if its unasked turn never ended", () => {
    const { hold, send } = playback(true);
    hold.start();
    send(turn("turn.created", "unasked", "assistant"));
    send(userSpeaks);
    send(voiceSays);
    expect(hold.held).toBe(true);
    send(turn("turn.done", "user", "user"));
    send(voiceSays);
    expect(hold.held).toBe(false);
  });

  // spec: UI-533
  test("without a context append nothing is held", () => {
    const { hold, send, last } = playback(true);
    send(userSpeaks);
    send(voiceSays);
    expect(hold.held).toBe(false);
    hold.apply();
    expect(last()).toEqual({ elementMuted: true, gate: 1 });
  });
});
