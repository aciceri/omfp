/**
 * The grouped file output of `ast_grep` and `ast_edit` (UI-916, UI-917), as recorded in
 * `code_intel_tool_calls.jsonl`. Both tools can report grouped output in `details.displayContent`.
 */

import type { DiffLine } from "@omfp/kit";

/** A file an applied tool preview changed, with a summary such as `2 replacements`. */
export interface EditedFile {
  readonly path: string;
  readonly note: string;
}

/** A body row of omp's grouped file output with the file it belongs to. */
export interface GroupedRow {
  /** The file's path as omp shows it (relative to the agent's cwd, absolute outside it), when a header named one. */
  readonly file: string | undefined;
  readonly text: string;
}

const GROUPED_HEADER = /^(#+)\s+(.*)$/;
/** A file header's note (`(2 replacements)`). */
const HEADER_NOTE = /\s+\([^)]*\)\s*$/;
/** A file header's hashline tag (`lib.rs#72CA`), as omp's store writes it. */
const HEADER_TAG = /#[0-9A-F]{4}$/;

/**
 * The body rows of omp's grouped file output (`formatGroupedFiles`): `#` headers nest folders (`# src/`, `## lib/`)
 * and name files (`### a.ts#TAG (1 replacement)`), the folded folders' chain giving the file's path; blank separator
 * rows are dropped. Rows before any header belong to `scope` (a single-file scope prints no header).
 */
export function groupedRows(text: string, scope: string | undefined): GroupedRow[] {
  const folders: string[] = [];
  let file = scope;
  const rows: GroupedRow[] = [];
  for (const line of text.split("\n")) {
    const header = GROUPED_HEADER.exec(line);
    if (header === null) {
      if (line.trim() !== "") {
        rows.push({ file, text: line });
      }
      continue;
    }
    const depth = (header[1] ?? "").length;
    const rest = (header[2] ?? "").trimEnd();
    folders.length = Math.min(folders.length, depth - 1);
    if (rest.endsWith("/")) {
      folders.push(rest);
      file = undefined;
      continue;
    }
    const name = rest.replace(HEADER_NOTE, "").replace(HEADER_TAG, "");
    file = folders.join("") + name;
  }
  return rows;
}

/** A code-frame row of search output: `*12│text` (a match starts), ` 13│text`; `:` or `|` in the model's text. */
const CODE_FRAME = /^\s*(\*?)(\d+)(?:│|[:|])(.*)$/;
/** An `ast_grep` match's metavariable captures, after its code. */
const CAPTURES = /^\s*meta: (.*)$/;

/** One `ast_grep` match: where it starts, its code and its metavariable captures. */
export interface AstMatch {
  readonly line: number;
  readonly code: string;
  /** `NAME=add, RET=u64`. */
  readonly captures: string | undefined;
}

/** The matches of an `ast_grep` result's grouped output by file, in omp's order; rows of `scope` when it has none. */
export function astMatches(output: string, scope: string | undefined): Map<string, AstMatch[]> {
  const files = new Map<string, AstMatch[]>();
  let current: { line: number; lines: string[]; captures: string | undefined } | undefined;
  let owner: string | undefined;
  const flush = () => {
    if (current !== undefined && owner !== undefined) {
      const matches = files.get(owner) ?? [];
      matches.push({ line: current.line, code: current.lines.join("\n"), captures: current.captures });
      files.set(owner, matches);
    }
    current = undefined;
  };
  for (const row of groupedRows(output, scope)) {
    if (row.file !== owner) {
      flush();
      owner = row.file;
    }
    const frame = CODE_FRAME.exec(row.text);
    if (frame !== null) {
      if (frame[1] === "*" || current === undefined) {
        flush();
        current = { line: Number(frame[2]), lines: [], captures: undefined };
      }
      current.lines.push(frame[3] ?? "");
      continue;
    }
    const captures = CAPTURES.exec(row.text);
    if (captures !== null && current !== undefined) {
      current.captures = captures[1];
    }
  }
  flush();
  return files;
}

/** An `ast_edit` change row of the display output: `-4│before`, `+4│after`. */
const CHANGE_ROW = /^\s*([+-])(\d+)│(.*)$/;

/** The changes of an `ast_edit` result's display output as diff lines by file; rows of `scope` when it has none. */
export function astEditDiffs(display: string, scope: string | undefined): Map<string, DiffLine[]> {
  const files = new Map<string, DiffLine[]>();
  for (const row of groupedRows(display, scope)) {
    const change = CHANGE_ROW.exec(row.text);
    if (change === null || row.file === undefined) {
      continue;
    }
    const line = Number(change[2]);
    const text = change[3] ?? "";
    const lines = files.get(row.file) ?? [];
    lines.push(change[1] === "-" ? { kind: "del", text, oldLine: line } : { kind: "add", text, newLine: line });
    files.set(row.file, lines);
  }
  return files;
}
