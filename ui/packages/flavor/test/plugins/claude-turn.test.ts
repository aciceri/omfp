// Deterministic Claude Dictate turns: control endpoint grace without a live transport or real timers.

import { expect, test } from "bun:test";
import { type ClaudeFinishReason, type ClaudeTurnOutcome, createClaudeTurn } from "../../src/live/claude-turn.ts";

function setup() {
  const timers: { callback: () => void; delayMs: number; cancelled: boolean }[] = [];
  const outcomes: ClaudeTurnOutcome[] = [];
  const finishes: ClaudeFinishReason[] = [];
  const turn = createClaudeTurn({
    closeStream: (reason) => finishes.push(reason),
    onOutcome: (outcome) => outcomes.push(outcome),
    schedule: (callback, delayMs) => {
      const timer = { callback, delayMs, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  });
  return { turn, timers, outcomes, finishes, closes: () => finishes.length };
}

// spec: DMN-1603
test("endpoint waits for grace, then closes once and keeps final transcript corrections", () => {
  const { turn, timers, outcomes, closes, finishes } = setup();
  turn.transcriptText("The first");
  turn.transcriptEndpoint();
  turn.transcriptEndpoint();
  expect(timers.map(({ delayMs }) => delayMs)).toEqual([900]);
  expect(closes()).toBe(0);
  expect(outcomes).toEqual([]);

  timers[0]?.callback();
  turn.finish();
  turn.transcriptEndpoint();
  expect(timers).toHaveLength(1);
  expect(closes()).toBe(1);
  expect(finishes).toEqual(["endpoint"]);
  turn.transcriptText("The final, uncorrected draft.");
  turn.transcriptText("The final version.");
  turn.transcriptText("   ");
  expect(outcomes).toEqual([]);

  turn.end();
  turn.end();
  turn.cancel();
  turn.transcriptText("Too late");
  turn.finish();
  expect(outcomes).toEqual([{ kind: "transcript", text: "The final version." }]);
  expect(closes()).toBe(1);
});

// spec: DMN-1603
test("transcript activity invalidates the current grace deadline, including an already queued timer", () => {
  const { turn, timers, outcomes, closes } = setup();
  turn.transcriptText("Only the beginning");
  turn.transcriptEndpoint();
  // A repeated snapshot still indicates transcript activity.
  turn.transcriptText("Only the beginning");
  expect(timers[0]?.cancelled).toBe(true);
  timers[0]?.callback();
  expect(closes()).toBe(0);

  turn.transcriptText("Only the beginning of the thought.");
  turn.transcriptEndpoint();
  expect(timers).toHaveLength(2);
  timers[0]?.callback();
  expect(closes()).toBe(0);
  timers[1]?.callback();
  expect(closes()).toBe(1);
  turn.end();
  expect(outcomes).toEqual([{ kind: "transcript", text: "Only the beginning of the thought." }]);
});

// spec: DMN-1603
test("manual finish preempts grace but does not deliver until transcript end", () => {
  const { turn, timers, outcomes, closes, finishes } = setup();
  turn.transcriptText("The draft");
  turn.transcriptEndpoint();
  turn.finish();
  expect(timers[0]?.cancelled).toBe(true);
  expect(closes()).toBe(1);
  expect(outcomes).toEqual([]);

  timers[0]?.callback();
  turn.finish();
  expect(finishes).toEqual(["manual"]);
  turn.transcriptText("The revised draft");
  turn.end();
  expect(closes()).toBe(1);
  expect(outcomes).toEqual([{ kind: "transcript", text: "The revised draft" }]);
});

// spec: DMN-1612
test("a silence finish reports the fallback rather than pretending an endpoint arrived", () => {
  const { turn, timers, outcomes, finishes } = setup();
  turn.transcriptText("The draft");
  turn.finish("silence");
  expect(timers).toEqual([]);
  expect(finishes).toEqual(["silence"]);
  expect(outcomes).toEqual([]);
  turn.end();
  expect(outcomes).toEqual([{ kind: "transcript", text: "The draft" }]);
});

// spec: DMN-1603
test("cancelling while listening clears grace, discards pending text, and does not send CloseStream", () => {
  const { turn, timers, outcomes, closes } = setup();
  turn.transcriptText("Discard this");
  turn.transcriptEndpoint();
  turn.cancel();
  expect(timers[0]?.cancelled).toBe(true);
  timers[0]?.callback();
  turn.transcriptText("Discard this too");
  turn.transcriptEndpoint();
  turn.finish();
  turn.end();
  turn.cancel();
  expect(timers).toHaveLength(1);
  expect(closes()).toBe(0);
  expect(outcomes).toEqual([{ kind: "cancelled" }]);
});

// spec: DMN-1603
test("cancelling while waiting for final corrections discards text", () => {
  const { turn, outcomes, closes } = setup();
  turn.transcriptText("Discard the draft");
  turn.finish();
  turn.cancel();
  turn.transcriptText("Discard the final version");
  turn.end();
  expect(closes()).toBe(1);
  expect(outcomes).toEqual([{ kind: "cancelled" }]);
});

// spec: DMN-1603
test("an ended turn with no nonempty utterance reports empty instead of submitting text", () => {
  const { turn, outcomes, closes } = setup();
  turn.finish();
  turn.transcriptText(" \t");
  expect(outcomes).toEqual([]);
  turn.end();
  turn.end();
  expect(closes()).toBe(1);
  expect(outcomes).toEqual([{ kind: "empty" }]);
});

// spec: DMN-1603
test("an explicit empty provider outcome discards provisional text", () => {
  const { turn, outcomes, closes } = setup();
  turn.transcriptText("A provisional transcript");
  turn.finish();
  turn.end("empty");
  turn.end("ok");
  expect(closes()).toBe(1);
  expect(outcomes).toEqual([{ kind: "empty" }]);
});

// spec: DMN-1603
test("a clean transcript end before finish settles the turn and cancels pending grace", () => {
  const { turn, timers, outcomes, closes } = setup();
  turn.transcriptEndpoint();
  turn.end();
  expect(timers[0]?.cancelled).toBe(true);
  timers[0]?.callback();
  turn.finish();
  expect(closes()).toBe(0);
  expect(outcomes).toEqual([{ kind: "empty" }]);
});
