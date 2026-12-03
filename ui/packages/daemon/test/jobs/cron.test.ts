// Cron schedules of declared jobs (DMN-323): fields, names, lists, ranges, steps, macros, the two day fields, and the
// errors naming the broken field. Times are local, as the daemon matches them.

import { expect, test } from "bun:test";
import { latestBetween, nextAfter, parseSchedule } from "../../src/features/jobs/cron.ts";

/** Local time as Unix ms. */
function local(year: number, month: number, day: number, hour = 0, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute).getTime();
}

/** The next `count` due times of `expression` after `from`. */
function times(expression: string, from: number, count: number): number[] {
  const schedule = parseSchedule(expression);
  const found: number[] = [];
  let after = from;
  for (let n = 0; n < count; n++) {
    const next = nextAfter(schedule, after);
    if (next === undefined) break;
    found.push(next);
    after = next;
  }
  return found;
}

// spec: DMN-323
test("five fields with lists, ranges, steps and names match local times strictly after the given one", () => {
  const monday = local(2026, 11, 16, 8, 0);
  expect(times("*/20 8-9 * * mon-fri", monday, 4)).toEqual([
    local(2026, 11, 16, 8, 20),
    local(2026, 11, 16, 8, 40),
    local(2026, 11, 16, 9, 0),
    local(2026, 11, 16, 9, 20),
  ]);
  // Friday 9:40 is followed by Monday 8:00.
  expect(times("*/20 8-9 * * MON-FRI", local(2026, 11, 20, 9, 40), 1)).toEqual([local(2026, 11, 23, 8, 0)]);
  expect(times("0 12 1,15 jan,jul *", monday, 2)).toEqual([local(2027, 1, 1, 12), local(2027, 1, 15, 12)]);
  // Day 7 is Sunday.
  expect(times("30 6 * * 7", monday, 1)).toEqual([local(2026, 11, 22, 6, 30)]);
});

// spec: DMN-323
test("both day fields restricted fire on either; macros expand", () => {
  // The 20th (a Friday) or any Monday.
  expect(times("0 0 20 * mon", local(2026, 11, 16, 1), 3)).toEqual([
    local(2026, 11, 20),
    local(2026, 11, 23),
    local(2026, 11, 30),
  ]);
  expect(times("@daily", local(2026, 11, 16, 1), 1)).toEqual([local(2026, 11, 17)]);
  expect(times("@hourly", local(2026, 11, 16, 1, 5), 1)).toEqual([local(2026, 11, 16, 2)]);
  expect(times("@weekly", local(2026, 11, 16, 1), 1)).toEqual([local(2026, 11, 22)]);
  expect(times("@monthly", local(2026, 11, 16, 1), 1)).toEqual([local(2026, 12, 1)]);
  expect(times("@yearly", local(2026, 11, 16, 1), 1)).toEqual([local(2027, 1, 1)]);
  // The 30th of February never comes.
  expect(times("0 0 30 2 *", local(2026, 11, 16), 1)).toEqual([]);
});

// spec: DMN-323
test("an invalid expression names the field and the reason", () => {
  const error = (expression: string) => {
    try {
      parseSchedule(expression);
      return "parsed";
    } catch (thrown) {
      return thrown instanceof Error ? thrown.message : String(thrown);
    }
  };
  expect(error("61 * * * *")).toBe("minute: 61 is out of range 0-59");
  expect(error("* 5-2 * * *")).toBe("hour: range 5-2 goes backwards");
  expect(error("* * * foo *")).toBe('month: "foo" is not a number or a name (jan…dec)');
  expect(error("* * * * */0")).toBe("day of week: a step is at least 1");
  expect(error("5/2 * * * *")).toBe("minute: a step needs * or a range before it: 5/2");
  expect(error("* * *")).toStartWith("expected 5 fields");
  expect(error("@reboot")).toStartWith("@reboot is not supported");
  expect(error("@often")).toStartWith("unknown macro @often");
});

// spec: DMN-325
test("the latest of many missed times is found without walking them all", () => {
  const minutes = parseSchedule("* * * * *");
  const from = local(2026, 11, 16, 8, 0);
  const now = local(2031, 11, 16, 8, 0) + 30_000;
  const started = performance.now();
  expect(latestBetween(minutes, from, now)).toBe(local(2031, 11, 16, 8, 0));
  // Walking five years of minutes one by one takes seconds; the bounded look-back takes milliseconds.
  expect(performance.now() - started).toBeLessThan(500);
  // A sparse schedule far back, a dense one only early in the window, and nothing in range.
  expect(latestBetween(parseSchedule("0 0 1 1 *"), from, now)).toBe(local(2031, 1, 1));
  expect(latestBetween(parseSchedule("* 0-11 * * *"), from, local(2026, 11, 17, 23, 59))).toBe(
    local(2026, 11, 17, 11, 59),
  );
  expect(latestBetween(parseSchedule("0 0 1 1 *"), from, local(2026, 12, 31, 23, 0))).toBeUndefined();
});
