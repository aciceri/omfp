/**
 * Cron schedules of declared jobs (DMN-323, port of the Rust daemon's `jobs/cron.rs`): five fields — minute, hour, day
 * of month, month, day of week — or a macro, matched in the host's local time zone, where a local time a
 * daylight-saving change skips does not fire and one it repeats fires once, at its first occurrence.
 */

/** How many years ahead a schedule is looked for: a matching time repeats within 28 years, the 30th of February never. */
const SEARCH_YEARS = 30;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MACROS: Record<string, string> = {
  yearly: "0 0 1 1 *",
  annually: "0 0 1 1 *",
  monthly: "0 0 1 * *",
  weekly: "0 0 * * 0",
  daily: "0 0 * * *",
  midnight: "0 0 * * *",
  hourly: "0 * * * *",
};

/** A refused cron expression; the message names the broken field (`minute: 61 is out of range 0-59`). */
export class CronError extends Error {
  override name = "CronError";
}

/** A parsed cron expression: the values each field matches. */
export interface Schedule {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  /** 1–12. */
  months: ReadonlySet<number>;
  /** 0–6, Sunday 0. */
  weekdays: ReadonlySet<number>;
  /** The day-of-month field does not start with `*` (Vixie cron's rule for the two day fields). */
  daysRestricted: boolean;
  weekdaysRestricted: boolean;
}

interface Field {
  name: string;
  min: number;
  max: number;
  names: readonly string[];
  nameBase: number;
}

const MINUTE: Field = { name: "minute", min: 0, max: 59, names: [], nameBase: 0 };
const HOUR: Field = { name: "hour", min: 0, max: 23, names: [], nameBase: 0 };
const DAY_OF_MONTH: Field = { name: "day of month", min: 1, max: 31, names: [], nameBase: 0 };
const MONTH: Field = { name: "month", min: 1, max: 12, names: MONTHS, nameBase: 1 };
const DAY_OF_WEEK: Field = { name: "day of week", min: 0, max: 7, names: DAYS, nameBase: 0 };

/** Parses a five-field cron expression or a macro; throws a {@link CronError}. */
export function parseSchedule(expression: string): Schedule {
  const trimmed = expression.trim();
  if (trimmed.startsWith("@")) {
    const name = trimmed.slice(1).toLowerCase();
    if (name === "reboot") {
      throw new CronError("@reboot is not supported: a job that must run when the daemon starts is a service");
    }
    const fields = MACROS[name];
    if (fields === undefined) {
      throw new CronError(
        `unknown macro ${trimmed}: expected @yearly, @annually, @monthly, @weekly, @daily, @midnight or @hourly`,
      );
    }
    return parseSchedule(fields);
  }
  const fields = trimmed.split(/\s+/).filter((field) => field !== "");
  const [minute = "", hour = "", day = "", month = "", weekday = ""] = fields;
  if (fields.length !== 5) {
    throw new CronError(
      `expected 5 fields (minute hour day-of-month month day-of-week) or a macro such as @daily, found ${fields.length}`,
    );
  }
  // Fields are checked in order, so the first broken one is named.
  const minutes = parseField(MINUTE, minute);
  const hours = parseField(HOUR, hour);
  const days = parseField(DAY_OF_MONTH, day);
  const months = parseField(MONTH, month);
  // Day 7 is Sunday, like 0.
  const weekdays = new Set([...parseField(DAY_OF_WEEK, weekday)].map((value) => value % 7));
  return {
    minutes,
    hours,
    days,
    months,
    weekdays,
    daysRestricted: !day.startsWith("*"),
    weekdaysRestricted: !weekday.startsWith("*"),
  };
}

function fieldError(field: Field, reason: string): CronError {
  return new CronError(`${field.name}: ${reason}`);
}

function parseField(field: Field, text: string): Set<number> {
  const set = new Set<number>();
  for (const item of text.split(",")) {
    const slash = item.indexOf("/");
    const base = slash < 0 ? item : item.slice(0, slash);
    const step = slash < 0 ? undefined : parseStep(field, item.slice(slash + 1));
    let low: number;
    let high: number;
    if (base === "*") {
      low = field.min;
      high = field.max;
    } else if (base.includes("-")) {
      const [from = "", to = ""] = base.split("-", 2);
      low = parseValue(field, from);
      high = parseValue(field, to);
      if (low > high) throw fieldError(field, `range ${low}-${high} goes backwards`);
    } else if (step !== undefined) {
      throw fieldError(field, `a step needs * or a range before it: ${item}`);
    } else {
      low = parseValue(field, base);
      high = low;
    }
    for (let value = low; value <= high; value += step ?? 1) set.add(value);
  }
  return set;
}

function parseStep(field: Field, text: string): number {
  if (!/^\d+$/.test(text)) throw fieldError(field, `step "${text}" is not a number`);
  const step = Number(text);
  if (step === 0) throw fieldError(field, "a step is at least 1");
  return step;
}

function parseValue(field: Field, text: string): number {
  const named = field.names.indexOf(text.toLowerCase());
  if (named >= 0) return named + field.nameBase;
  if (!/^\d+$/.test(text)) {
    const first = field.names[0];
    throw fieldError(
      field,
      first === undefined
        ? `"${text}" is not a number`
        : `"${text}" is not a number or a name (${first}…${field.names.at(-1) ?? first})`,
    );
  }
  const value = Number(text);
  if (value < field.min || value > field.max) {
    throw fieldError(field, `${value} is out of range ${field.min}-${field.max}`);
  }
  return value;
}

/** Whether the local date's day matches: with both day fields restricted, either one (Vixie cron), else both. */
function dayMatches(schedule: Schedule, date: Date): boolean {
  const day = schedule.days.has(date.getDate());
  const weekday = schedule.weekdays.has(date.getDay());
  return schedule.daysRestricted && schedule.weekdaysRestricted ? day || weekday : day && weekday;
}

/** A local calendar minute. */
interface LocalMinute {
  year: number;
  /** 0–11. */
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/** The first local minute at or after `from` that matches; `undefined` within {@link SEARCH_YEARS}. */
function nextLocal(schedule: Schedule, from: LocalMinute): LocalMinute | undefined {
  const limit = from.year + SEARCH_YEARS;
  // A noon date walks days without meeting a daylight-saving change.
  let date = new Date(from.year, from.month, from.day, 12);
  let { hour, minute } = from;
  const nextDay = () => {
    date = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 12);
    hour = 0;
    minute = 0;
  };
  for (;;) {
    if (date.getFullYear() > limit) return undefined;
    if (!schedule.months.has(date.getMonth() + 1)) {
      date = new Date(date.getFullYear(), date.getMonth() + 1, 1, 12);
      hour = 0;
      minute = 0;
      continue;
    }
    if (!dayMatches(schedule, date)) {
      nextDay();
      continue;
    }
    const nextHour = nextIn(schedule.hours, hour, 23);
    if (nextHour === undefined) {
      nextDay();
      continue;
    }
    if (nextHour !== hour) {
      hour = nextHour;
      minute = 0;
    }
    const nextMinute = nextIn(schedule.minutes, minute, 59);
    if (nextMinute !== undefined) {
      return { year: date.getFullYear(), month: date.getMonth(), day: date.getDate(), hour, minute: nextMinute };
    }
    if (hour < 23) {
      hour += 1;
      minute = 0;
    } else {
      nextDay();
    }
  }
}

function nextIn(set: ReadonlySet<number>, from: number, max: number): number | undefined {
  for (let value = from; value <= max; value++) if (set.has(value)) return value;
  return undefined;
}

/**
 * The next due time strictly after `afterMs` (Unix ms), as Unix ms: a local time a daylight-saving change skips does
 * not fire, one it repeats fires once (its first occurrence). `undefined` when nothing matches within 30 years.
 */
export function nextAfter(schedule: Schedule, afterMs: number): number | undefined {
  const after = new Date(afterMs);
  let from: LocalMinute = {
    year: after.getFullYear(),
    month: after.getMonth(),
    day: after.getDate(),
    hour: after.getHours(),
    minute: after.getMinutes(),
  };
  for (;;) {
    const due = nextLocal(schedule, from);
    if (due === undefined) return undefined;
    // A repeated local time resolves to its first occurrence; a skipped one to another local time (not fired).
    const at = new Date(due.year, due.month, due.day, due.hour, due.minute);
    const exists = at.getHours() === due.hour && at.getMinutes() === due.minute && at.getDate() === due.day;
    if (exists && at.getTime() > afterMs) return at.getTime();
    const next = new Date(due.year, due.month, due.day, 12);
    from =
      due.minute < 59
        ? { ...due, minute: due.minute + 1 }
        : due.hour < 23
          ? { ...due, hour: due.hour + 1, minute: 0 }
          : (() => {
              next.setDate(next.getDate() + 1);
              return { year: next.getFullYear(), month: next.getMonth(), day: next.getDate(), hour: 0, minute: 0 };
            })();
  }
}

/** The first window {@link latestBetween} looks back over; it doubles until a time matches or `afterMs` is reached. */
const LOOK_BACK_MS = 60 * 60_000;

/**
 * The latest due time in `(afterMs, atMs]`, `undefined` without one (DMN-325), found without walking every time
 * between them: it looks back over a window that doubles until one matches, so a year of a minute schedule costs a
 * few dozen steps, not half a million.
 */
export function latestBetween(schedule: Schedule, afterMs: number, atMs: number): number | undefined {
  for (let window = LOOK_BACK_MS; ; window *= 2) {
    const from = Math.max(afterMs, atMs - window);
    let latest: number | undefined;
    for (let next = nextAfter(schedule, from); next !== undefined && next <= atMs; next = nextAfter(schedule, next)) {
      latest = next;
    }
    // A time after `from` is later than any before it; with `from` at `afterMs` there is nothing more to look at.
    if (latest !== undefined || from === afterMs) return latest;
  }
}
