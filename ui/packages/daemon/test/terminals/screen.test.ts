// The VT emulator behind `terminals.screen`: what programs write (shells, readline, full-screen programs) ends up as
// the visible text and cursor xterm.js would show.

import { expect, test } from "bun:test";
import { MAX_CELL, MAX_PENDING, Screen } from "../../src/features/terminals/screen.ts";
import { SCREEN_BUDGET } from "../../src/features/terminals.ts";

function screen(cols: number, rows: number, ...writes: string[]): Screen {
  const created = new Screen(cols, rows);
  for (const text of writes) created.process(new TextEncoder().encode(text));
  return created;
}

// spec: TRM-106
test("text wraps at the last column and scrolls at the bottom", () => {
  const shown = screen(5, 3, "abcdefg\r\nxy\r\nz");
  expect(shown.contents()).toBe("fg\nxy\nz");
  expect(shown.cursor).toEqual({ row: 2, column: 1, visible: true });

  const full = screen(3, 2, "abc");
  expect(full.cursor.column).toBe(2);
  full.process(new TextEncoder().encode("\r\nd"));
  expect(full.contents()).toBe("abc\nd");
});

// spec: TRM-106
test("cursor moves, erases, inserts and deletes as readline and editors use them", () => {
  expect(screen(10, 3, "hello\x1b[3D\x1b[K!").contents()).toBe("he!");
  expect(screen(10, 3, "abcdef\x1b[1;3H\x1b[2P").contents()).toBe("abef");
  expect(screen(10, 3, "abcdef\x1b[1;3H\x1b[2@XY").contents()).toBe("abXYcdef");
  expect(screen(10, 3, "one\r\ntwo\r\nthree\x1b[2;1H\x1b[M").contents()).toBe("one\nthree");
  expect(screen(10, 3, "one\r\ntwo\x1b[1;1H\x1b[L").contents()).toBe("\none\ntwo");
  expect(screen(10, 3, "one\r\ntwo\x1b[2J\x1b[H!").contents()).toBe("!");
  expect(screen(10, 3, "abcdef\x1b[1;2H\x1b[3X").contents()).toBe("a   ef");
  expect(screen(20, 2, "a\tb").contents()).toBe("a       b");
  expect(screen(10, 3, "ab\x1b7\x1b[3;5Hz\x1b8c").cursor).toEqual({ row: 0, column: 3, visible: true });
});

// spec: TRM-106
test("the scroll region scrolls only its lines", () => {
  const shown = screen(5, 4, "top\r\na\r\nb\r\nbot\x1b[2;3r\x1b[3;1H\nc");
  expect(shown.contents()).toBe("top\nb\nc\nbot");
  expect(screen(5, 3, "a\r\nb\r\nc\x1b[H\x1bMz").contents()).toBe("z\na\nb");
});

// spec: TRM-106
test("the alternate screen is separate and the primary one comes back", () => {
  const shown = screen(10, 3, "shell$ \x1b[?1049h\x1b[Hvim");
  expect(shown.alternateScreen).toBe(true);
  expect(shown.contents()).toBe("vim");
  shown.process(new TextEncoder().encode("\x1b[?1049l"));
  expect(shown.alternateScreen).toBe(false);
  expect(shown.contents()).toBe("shell$");
  expect(shown.cursor).toEqual({ row: 0, column: 7, visible: true });
});

// spec: TRM-106
test("titles, colors and other strings leave no text; wide characters take two cells", () => {
  expect(screen(20, 2, "\x1b]0;title\x07\x1b[1;31mred\x1b[0m\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\").contents()).toBe(
    "redlink",
  );
  const wide = screen(6, 2, "日本x");
  expect(wide.contents()).toBe("日本x");
  expect(wide.cursor.column).toBe(5);
  expect(screen(3, 2, "ab日").contents()).toBe("ab\n日");
  // A character split across two writes is decoded once whole.
  const bytes = new TextEncoder().encode("é");
  const split = new Screen(4, 1);
  split.process(bytes.subarray(0, 1));
  split.process(bytes.subarray(1));
  expect(split.contents()).toBe("é");
});

// spec: TRM-106
test("resizing keeps the top-left and clamps the cursor", () => {
  const shown = screen(10, 4, "abcdefgh\r\n12\r\n\r\nend");
  shown.resize(4, 2);
  expect(shown.contents()).toBe("abcd\n12");
  expect(shown.cursor).toEqual({ row: 1, column: 3, visible: true });
  expect([shown.cols, shown.rows]).toEqual([4, 2]);
});

// spec: TRM-106
test("huge parameters are clamped: a forward tab of 309 nines ends at the last column at once", () => {
  const shown = screen(20, 2, `a\x1b[${"9".repeat(309)}Ib`);
  expect(shown.contents()).toBe("a                  b");
  expect(screen(20, 2, `\x1b[${"9".repeat(100_000)}Cx`).contents()).toBe("                   x");
  // A sequence cut short by its length limit still ends at its final byte.
  expect(screen(10, 2, `\x1b[${"1;".repeat(1_000)}mok`).contents()).toBe("ok");
});

// spec: TRM-202
test("a chunk of thousands of full-screen clears is processed a budget at a time", () => {
  const shown = new Screen(400, 200);
  const clears = "\x1b[2J".repeat(16_384);
  shown.write(new TextEncoder().encode(`text${clears}end`));
  // One operation writes at most two full grids beyond the budget.
  const bound = SCREEN_BUDGET + 2 * 400 * 200;
  let runs = 0;
  for (;;) {
    runs += 1;
    const done = shown.run(SCREEN_BUDGET);
    expect(shown.lastWork).toBeLessThanOrEqual(bound);
    if (done) break;
  }
  expect(runs).toBeGreaterThan(1_000);
  expect(shown.contents()).toBe("    end");
});

// spec: TRM-202
test("output the emulator has not caught up with is bounded: the oldest is dropped", () => {
  const shown = new Screen(80, 24);
  const chunk = new TextEncoder().encode("\r".repeat(MAX_PENDING));
  for (let n = 0; n < 3; n++) shown.write(chunk);
  shown.write(new TextEncoder().encode("\x1b[Hstill works"));
  expect(shown.run()).toBe(true);
  expect(shown.lastWork).toBeLessThanOrEqual(MAX_PENDING + 20);
  expect(shown.contents()).toBe("still works");
});

// spec: TRM-202
test("combining marks repeated forever keep one cell bounded", () => {
  const shown = new Screen(80, 24);
  shown.process(new TextEncoder().encode("a"));
  const marks = new TextEncoder().encode("\u0301".repeat(8_192));
  for (let n = 0; n < 256; n++) shown.process(marks);
  expect(shown.contents().length).toBeLessThanOrEqual(MAX_CELL);
  expect(shown.contents().startsWith("a\u0301\u0301")).toBe(true);
  expect(shown.cursor.column).toBe(1);
  // A few marks still join their character.
  expect(screen(10, 1, "e\u0301x").contents()).toBe("e\u0301x");
});
