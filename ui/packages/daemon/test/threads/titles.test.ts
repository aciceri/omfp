// The bookkeeping of generated titles (DMN-1070) on the kernel thread: a prompt of megabytes is cut and counted by its
// first characters only, never expanded whole.

import { afterEach, expect, test } from "bun:test";
import { placeholderTitle } from "../../src/features/threads.ts";
import { RollingTitle } from "../../src/features/titles.ts";

const iterate = String.prototype[Symbol.iterator];

afterEach(() => {
  String.prototype[Symbol.iterator] = iterate;
});

// spec: DMN-1070
test("observing a huge message iterates only the characters its context keeps", () => {
  let steps = 0;
  function* counting(this: string) {
    for (const char of iterate.call(this)) {
      steps += 1;
      yield char;
    }
  }
  // A counting iterator in place of the strings' own, for this test only.
  String.prototype[Symbol.iterator] = counting as unknown as typeof iterate;
  const policy = new RollingTitle();
  // Astral characters first: cutting counts code points, not UTF-16 units.
  policy.observe(`${"😀".repeat(10)}${"a".repeat(12 * 1024 * 1024)}`);
  String.prototype[Symbol.iterator] = iterate;

  expect(steps).toBeLessThan(10_000);
  const context = policy.context("", []);
  const origin = /^Earlier project context: (.*)$/m.exec(context)?.[1] ?? "";
  expect([...origin]).toHaveLength(1000);
  expect(origin.startsWith("😀".repeat(10))).toBe(true);
  const admitted = /^User: (.*)$/m.exec(context)?.[1] ?? "";
  expect([...admitted]).toHaveLength(600);
  // One message of 400 characters or more counts fully toward a reconsideration.
  for (const message of ["b", "c", "d"]) policy.observe(message);
  expect(policy.ready(false, Date.now())).toBe(true);
});

// spec: DMN-1070
test("a huge first message's placeholder title reads only the words it can show", () => {
  let steps = 0;
  function* counting(this: string) {
    for (const char of iterate.call(this)) {
      steps += 1;
      yield char;
    }
  }
  String.prototype[Symbol.iterator] = counting as unknown as typeof iterate;
  const long = placeholderTitle(`${"😀".repeat(10)}${"a".repeat(12 * 1024 * 1024)} tail`);
  const many = placeholderTitle(`one two three four five six seven ${"b ".repeat(1024 * 1024)}`);
  String.prototype[Symbol.iterator] = iterate;

  expect(steps).toBeLessThan(1_000);
  expect(long).toBe(`${"😀".repeat(10)}${"a".repeat(38)}…`);
  expect(many).toBe("one two three four five six…");
  expect(placeholderTitle("  short  title ")).toBe("short title");
  expect(placeholderTitle(" \n ")).toBe("");
});
