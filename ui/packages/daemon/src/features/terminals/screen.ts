/**
 * A minimal VT100/xterm screen for `terminals.screen` (TRM-106): it follows a PTY's output well enough to give an agent
 * the visible text, the cursor and whether the program uses the alternate screen, the way the Rust daemon's `vt100`
 * parser did. It keeps no scrollback and no attributes (colors, bold, … are parsed and dropped): windows render the raw
 * bytes with xterm.js themselves.
 *
 * Handled: printable text with autowrap and wide characters, C0 controls (BS, HT, LF/VT/FF, CR), ESC 7/8/D/E/M/c,
 * charset designations (ignored), CSI cursor movement (A–G, H/f, `, a, d, e, I, Z), erase (J, K, X), insert/delete
 * (@, P, L, M), scrolling (S, T) and its region (r), save/restore (s, u), DECTCEM (`?25`), autowrap (`?7`) and the
 * alternate screen (`?47`, `?1047`, `?1049`); OSC, DCS, SOS, PM and APC strings are skipped up to BEL or ST.
 */

/** A blank cell. */
const BLANK = " ";
/** The cell right of a wide character. */
const WIDE_TAIL = "";
const TAB_WIDTH = 8;
/** The largest CSI parameter taken (xterm's); larger ones count as this. */
const MAX_PARAM = 65_535;
/** The longest CSI sequence kept; characters past it are dropped, so no sequence grows without bound. */
const MAX_CSI = 256;
/** The longest text one cell keeps (its character and the combining marks joining it); further marks are dropped. */
export const MAX_CELL = 32;
/**
 * The most output kept waiting for the emulator, in characters: past it the oldest waiting output is dropped (the
 * screen is then only approximate until the program redraws it), so a program writing faster than the emulator's
 * budget cannot pile up memory.
 */
export const MAX_PENDING = 1024 * 1024;

type Grid = string[][];

type State = "ground" | "escape" | "escape_skip" | "csi" | "string" | "string_escape";

interface Cursor {
  row: number;
  col: number;
}

/** The cursor as `terminals.screen` reports it. */
export interface ScreenCursor {
  row: number;
  column: number;
  visible: boolean;
}

export class Screen {
  #cols: number;
  #rows: number;
  #primary: Grid;
  #alternate: Grid;
  #grid: Grid;
  #alternateActive = false;
  #row = 0;
  #col = 0;
  /** The last column was written: the next printable character wraps first. */
  #wrapPending = false;
  #saved: Cursor = { row: 0, col: 0 };
  #cursorVisible = true;
  #autowrap = true;
  #top = 0;
  #bottom: number;
  #state: State = "ground";
  /** The CSI sequence collected so far, after `ESC [`. */
  #csi = "";
  readonly #decoder = new TextDecoder("utf-8", { fatal: false });
  /** Decoded output not processed yet, oldest first, and how far into the first string processing got. */
  readonly #pending: string[] = [];
  #pendingChars = 0;
  #offset = 0;
  /** Work done by the current `run`: one unit per character and per cell written. */
  #work = 0;

  constructor(cols: number, rows: number) {
    this.#cols = cols;
    this.#rows = rows;
    this.#bottom = rows - 1;
    this.#primary = blankGrid(cols, rows);
    this.#alternate = blankGrid(cols, rows);
    this.#grid = this.#primary;
  }

  get cols(): number {
    return this.#cols;
  }

  get rows(): number {
    return this.#rows;
  }

  get alternateScreen(): boolean {
    return this.#alternateActive;
  }

  get cursor(): ScreenCursor {
    return { row: this.#row, column: this.#col, visible: this.#cursorVisible };
  }

  /** The visible text: rows without trailing blanks, without trailing blank rows. */
  contents(): string {
    const lines = this.#grid.map((row) => row.join("").trimEnd());
    while (lines.length > 0 && lines.at(-1) === "") lines.pop();
    return lines.join("\n");
  }

  /** Feeds PTY output and processes all of it (tests; the daemon uses `write` and `run`). */
  process(bytes: Uint8Array): void {
    this.write(bytes);
    this.run();
  }

  /** Queues PTY output for `run`. */
  write(bytes: Uint8Array): void {
    const text = this.#decoder.decode(bytes, { stream: true });
    if (text === "") return;
    this.#pending.push(text);
    this.#pendingChars += text.length;
    while (this.#pendingChars > MAX_PENDING && this.#pending.length > 1) {
      const dropped = this.#pending.shift() ?? "";
      this.#pendingChars -= dropped.length - this.#offset;
      this.#offset = 0;
      // The dropped output may have ended inside a sequence.
      this.#state = "ground";
      this.#csi = "";
    }
  }

  /**
   * Processes queued output until about `budget` units of work were done (one per character and per cell written; one
   * operation writes at most two full grids); `true` when nothing is left to process.
   */
  run(budget = Number.POSITIVE_INFINITY): boolean {
    this.#work = 0;
    for (;;) {
      const text = this.#pending[0];
      if (text === undefined) return true;
      while (this.#offset < text.length) {
        if (this.#work >= budget) return false;
        const code = text.codePointAt(this.#offset) ?? 0;
        const char = code > 0xffff ? text.slice(this.#offset, this.#offset + 2) : (text[this.#offset] as string);
        this.#offset += char.length;
        this.#pendingChars -= char.length;
        this.#work += 1;
        this.#char(char);
      }
      this.#pending.shift();
      this.#offset = 0;
    }
  }

  /** The work the last `run` did. */
  get lastWork(): number {
    return this.#work;
  }

  /** Blank rows, counted as work. */
  #blank(rows: number): Grid {
    this.#work += rows * this.#cols;
    return blankGrid(this.#cols, rows);
  }

  /** Resizes the screen, keeping the top-left of what it shows. */
  resize(cols: number, rows: number): void {
    this.#primary = resizeGrid(this.#primary, cols, rows);
    this.#alternate = resizeGrid(this.#alternate, cols, rows);
    this.#grid = this.#alternateActive ? this.#alternate : this.#primary;
    this.#cols = cols;
    this.#rows = rows;
    this.#top = 0;
    this.#bottom = rows - 1;
    this.#row = Math.min(this.#row, rows - 1);
    this.#col = Math.min(this.#col, cols - 1);
    this.#saved = { row: Math.min(this.#saved.row, rows - 1), col: Math.min(this.#saved.col, cols - 1) };
    this.#wrapPending = false;
  }

  #char(char: string): void {
    const code = char.codePointAt(0) ?? 0;
    switch (this.#state) {
      case "ground":
        if (code < 0x20 || code === 0x7f) this.#control(code);
        else this.#print(char);
        return;
      case "escape":
        this.#escape(char, code);
        return;
      case "escape_skip":
        this.#state = "ground";
        return;
      case "csi":
        if (code === 0x1b) {
          this.#state = "escape";
        } else if (code === 0x18 || code === 0x1a) {
          this.#state = "ground";
        } else if (code < 0x20) {
          this.#control(code);
        } else if (code >= 0x40 && code <= 0x7e) {
          this.#state = "ground";
          this.#dispatch(this.#csi, char);
        } else {
          if (this.#csi.length < MAX_CSI) this.#csi += char;
        }
        return;
      case "string":
        if (code === 0x07 || code === 0x18 || code === 0x1a || code === 0x9c) this.#state = "ground";
        else if (code === 0x1b) this.#state = "string_escape";
        return;
      case "string_escape":
        // `ESC \` is ST; any other escape ends the string and starts that sequence.
        if (char === "\\") this.#state = "ground";
        else this.#escape(char, code);
        return;
    }
  }

  #control(code: number): void {
    switch (code) {
      case 0x08:
        if (this.#col > 0) this.#col -= 1;
        this.#wrapPending = false;
        return;
      case 0x09:
        this.#col = Math.min(this.#cols - 1, (Math.floor(this.#col / TAB_WIDTH) + 1) * TAB_WIDTH);
        this.#wrapPending = false;
        return;
      case 0x0a:
      case 0x0b:
      case 0x0c:
        this.#lineFeed();
        return;
      case 0x0d:
        this.#col = 0;
        this.#wrapPending = false;
        return;
      case 0x1b:
        this.#state = "escape";
        return;
      default:
    }
  }

  #escape(char: string, code: number): void {
    this.#state = "ground";
    switch (char) {
      case "[":
        this.#state = "csi";
        this.#csi = "";
        return;
      case "]":
      case "P":
      case "X":
      case "^":
      case "_":
        this.#state = "string";
        return;
      case "(":
      case ")":
      case "*":
      case "+":
      case "-":
      case ".":
      case "/":
      case "#":
      case "%":
      case " ":
        this.#state = "escape_skip";
        return;
      case "7":
        this.#saveCursor();
        return;
      case "8":
        this.#restoreCursor();
        return;
      case "D":
        this.#lineFeed();
        return;
      case "E":
        this.#col = 0;
        this.#lineFeed();
        return;
      case "M":
        this.#reverseIndex();
        return;
      case "c":
        this.#reset();
        return;
      default:
        if (code < 0x20) this.#control(code);
    }
  }

  #print(char: string): void {
    const width = Bun.stringWidth(char);
    if (width === 0) {
      // A combining mark joins the character before it, up to a cell's bound: a program repeating marks forever
      // cannot grow one cell without limit.
      const col = this.#wrapPending ? this.#col : this.#col - 1;
      if (col >= 0) {
        const row = this.#grid[this.#row] as string[];
        const at = row[col] === WIDE_TAIL && col > 0 ? col - 1 : col;
        const cell = row[at] as string;
        if (cell.length + char.length <= MAX_CELL) row[at] = cell + char;
      }
      return;
    }
    if (this.#wrapPending || (width === 2 && this.#col === this.#cols - 1)) {
      if (this.#autowrap) {
        this.#col = 0;
        this.#lineFeed();
      } else if (width === 2) {
        return;
      }
      this.#wrapPending = false;
    }
    const row = this.#grid[this.#row] as string[];
    this.#clearWide(row, this.#col);
    row[this.#col] = char;
    if (width === 2) {
      this.#clearWide(row, this.#col + 1);
      row[this.#col + 1] = WIDE_TAIL;
    }
    const next = this.#col + width;
    if (next >= this.#cols) {
      this.#col = this.#cols - 1;
      this.#wrapPending = true;
    } else {
      this.#col = next;
    }
  }

  /** Blanks the other half of a wide character that writing at `col` breaks. */
  #clearWide(row: string[], col: number): void {
    if (row[col] === WIDE_TAIL && col > 0) row[col - 1] = BLANK;
    if (row[col + 1] === WIDE_TAIL) row[col + 1] = BLANK;
  }

  #dispatch(sequence: string, final: string): void {
    const marker = /^[<=>?]/.test(sequence) ? (sequence[0] as string) : "";
    const body = marker === "" ? sequence : sequence.slice(1);
    // Intermediates (SP … /) make another sequence (e.g. `CSI SP q`, cursor style): ignored.
    if (/[\x20-\x2f]/.test(body)) return;
    const params = body === "" ? [] : body.split(";").map((part) => Number.parseInt(part.split(":")[0] ?? "", 10));
    // A parameter is at most 65535, as xterm takes it: a huge one (`Infinity` past 308 digits) cannot stall the parser.
    const arg = (index: number, fallback = 1) => {
      const value = params[index];
      return value === undefined || Number.isNaN(value) || value === 0 ? fallback : Math.min(value, MAX_PARAM);
    };
    if (marker === "?") {
      if (final === "h" || final === "l") this.#privateModes(params, final === "h");
      return;
    }
    if (marker !== "") return;
    switch (final) {
      case "@":
        this.#insertCells(arg(0));
        break;
      case "A":
        this.#moveTo(this.#row - arg(0), this.#col, true);
        break;
      case "B":
      case "e":
        this.#moveTo(this.#row + arg(0), this.#col, true);
        break;
      case "C":
      case "a":
        this.#moveTo(this.#row, this.#col + arg(0));
        break;
      case "D":
        this.#moveTo(this.#row, this.#col - arg(0));
        break;
      case "E":
        this.#moveTo(this.#row + arg(0), 0, true);
        break;
      case "F":
        this.#moveTo(this.#row - arg(0), 0, true);
        break;
      case "G":
      case "`":
        this.#moveTo(this.#row, arg(0) - 1);
        break;
      case "H":
      case "f":
        this.#moveTo(arg(0) - 1, arg(1) - 1);
        break;
      case "I":
        this.#moveTo(this.#row, (Math.floor(this.#col / TAB_WIDTH) + arg(0)) * TAB_WIDTH);
        break;
      case "Z":
        this.#moveTo(this.#row, Math.max(0, (Math.ceil(this.#col / TAB_WIDTH) - arg(0)) * TAB_WIDTH));
        break;
      case "d":
        this.#moveTo(arg(0) - 1, this.#col);
        break;
      case "J":
        this.#eraseDisplay(params[0] ?? 0);
        break;
      case "K":
        this.#eraseLine(params[0] ?? 0);
        break;
      case "X":
        this.#fill(this.#row, this.#col, Math.min(this.#cols, this.#col + arg(0)));
        this.#wrapPending = false;
        break;
      case "P":
        this.#deleteCells(arg(0));
        break;
      case "L":
        this.#insertLines(arg(0));
        break;
      case "M":
        this.#deleteLines(arg(0));
        break;
      case "S":
        this.#scrollUp(arg(0));
        break;
      case "T":
        this.#scrollDown(arg(0));
        break;
      case "r": {
        const top = arg(0) - 1;
        const bottom = arg(1, this.#rows) - 1;
        if (top < bottom && bottom < this.#rows) {
          this.#top = top;
          this.#bottom = bottom;
          this.#moveTo(0, 0);
        }
        break;
      }
      case "s":
        this.#saveCursor();
        break;
      case "u":
        this.#restoreCursor();
        break;
      default:
    }
  }

  #privateModes(params: number[], set: boolean): void {
    for (const mode of params) {
      switch (mode) {
        case 7:
          this.#autowrap = set;
          break;
        case 25:
          this.#cursorVisible = set;
          break;
        case 47:
        case 1047:
          this.#switchScreen(set, mode === 1047 && !set);
          break;
        case 1049:
          if (set) {
            this.#saveCursor();
            this.#switchScreen(true, true);
          } else {
            this.#switchScreen(false, false);
            this.#restoreCursor();
          }
          break;
        default:
      }
    }
  }

  /** Shows the alternate screen (`alternate`) or the primary one, clearing the alternate one when `clear`. */
  #switchScreen(alternate: boolean, clear: boolean): void {
    if (clear) this.#alternate = this.#blank(this.#rows);
    this.#alternateActive = alternate;
    this.#grid = alternate ? this.#alternate : this.#primary;
    this.#wrapPending = false;
  }

  /** Moves the cursor, clamped to the screen (to the scroll region when `inRegion` and the cursor is inside it). */
  #moveTo(row: number, col: number, inRegion = false): void {
    let top = 0;
    let bottom = this.#rows - 1;
    if (inRegion && this.#row >= this.#top && this.#row <= this.#bottom) {
      top = this.#top;
      bottom = this.#bottom;
    }
    this.#row = Math.max(top, Math.min(bottom, row));
    this.#col = Math.max(0, Math.min(this.#cols - 1, col));
    this.#wrapPending = false;
  }

  #lineFeed(): void {
    this.#wrapPending = false;
    if (this.#row === this.#bottom) this.#scrollUp(1);
    else if (this.#row < this.#rows - 1) this.#row += 1;
  }

  #reverseIndex(): void {
    this.#wrapPending = false;
    if (this.#row === this.#top) this.#scrollDown(1);
    else if (this.#row > 0) this.#row -= 1;
  }

  /** Scrolls the region up by `count` lines: blank lines enter at its bottom. */
  #scrollUp(count: number, top = this.#top): void {
    const lines = Math.min(count, this.#bottom - top + 1);
    this.#grid.splice(top, lines);
    this.#grid.splice(this.#bottom - lines + 1, 0, ...this.#blank(lines));
  }

  /** Scrolls the region down by `count` lines: blank lines enter at its top. */
  #scrollDown(count: number, top = this.#top): void {
    const lines = Math.min(count, this.#bottom - top + 1);
    this.#grid.splice(this.#bottom - lines + 1, lines);
    this.#grid.splice(top, 0, ...this.#blank(lines));
  }

  #insertLines(count: number): void {
    if (this.#row < this.#top || this.#row > this.#bottom) return;
    this.#scrollDown(count, this.#row);
    this.#col = 0;
    this.#wrapPending = false;
  }

  #deleteLines(count: number): void {
    if (this.#row < this.#top || this.#row > this.#bottom) return;
    this.#scrollUp(count, this.#row);
    this.#col = 0;
    this.#wrapPending = false;
  }

  #insertCells(count: number): void {
    const row = this.#grid[this.#row] as string[];
    const cells = Math.min(count, this.#cols - this.#col);
    this.#work += this.#cols;
    row.splice(this.#col, 0, ...new Array<string>(cells).fill(BLANK));
    row.length = this.#cols;
    this.#wrapPending = false;
  }

  #deleteCells(count: number): void {
    const row = this.#grid[this.#row] as string[];
    const cells = Math.min(count, this.#cols - this.#col);
    this.#work += this.#cols;
    row.splice(this.#col, cells);
    row.push(...new Array<string>(cells).fill(BLANK));
    this.#wrapPending = false;
  }

  /** Blanks columns `from` (included) to `to` (excluded) of `row`. */
  #fill(row: number, from: number, to: number): void {
    const cells = this.#grid[row] as string[];
    this.#work += to - from;
    for (let col = from; col < to; col++) cells[col] = BLANK;
  }

  #eraseLine(mode: number): void {
    if (mode === 0) this.#fill(this.#row, this.#col, this.#cols);
    else if (mode === 1) this.#fill(this.#row, 0, this.#col + 1);
    else if (mode === 2) this.#fill(this.#row, 0, this.#cols);
    this.#wrapPending = false;
  }

  #eraseDisplay(mode: number): void {
    if (mode === 0) {
      this.#fill(this.#row, this.#col, this.#cols);
      for (let row = this.#row + 1; row < this.#rows; row++) this.#fill(row, 0, this.#cols);
    } else if (mode === 1) {
      for (let row = 0; row < this.#row; row++) this.#fill(row, 0, this.#cols);
      this.#fill(this.#row, 0, this.#col + 1);
    } else if (mode === 2 || mode === 3) {
      for (let row = 0; row < this.#rows; row++) this.#fill(row, 0, this.#cols);
    }
    this.#wrapPending = false;
  }

  #saveCursor(): void {
    this.#saved = { row: this.#row, col: this.#col };
  }

  #restoreCursor(): void {
    this.#row = this.#saved.row;
    this.#col = this.#saved.col;
    this.#wrapPending = false;
  }

  #reset(): void {
    this.#primary = this.#blank(this.#rows);
    this.#alternate = this.#blank(this.#rows);
    this.#grid = this.#primary;
    this.#alternateActive = false;
    this.#row = 0;
    this.#col = 0;
    this.#wrapPending = false;
    this.#saved = { row: 0, col: 0 };
    this.#cursorVisible = true;
    this.#autowrap = true;
    this.#top = 0;
    this.#bottom = this.#rows - 1;
  }
}

function blankGrid(cols: number, rows: number): Grid {
  return Array.from({ length: rows }, () => new Array<string>(cols).fill(BLANK));
}

function resizeGrid(grid: Grid, cols: number, rows: number): Grid {
  const resized = grid.slice(0, rows).map((row) => {
    const cells = row.slice(0, cols);
    while (cells.length < cols) cells.push(BLANK);
    // A wide character cut in half by the new width goes.
    if (row[cols] === WIDE_TAIL) cells[cols - 1] = BLANK;
    return cells;
  });
  return resized.concat(blankGrid(cols, rows - resized.length));
}
