/**
 * `ast_grep` and `ast_edit` (AGT-406..AGT-408): omp's structural search and rewrite tools over the `ast-grep` CLI
 * (`ast-grep run --json=stream`), registered only when `ast-grep` is on the daemon's PATH. Same names and parameters
 * as omp's, and omp's result `details` (`fileMatches`, `matchCount`, `fileCount`, `displayContent` code frames grouped
 * under `# <path>` headers; `fileReplacements`, `totalReplacements`, `filesTouched`, `applied`, `displayContent`
 * `-N│before` / `+N│after` rows), which the app's search and edit cards read. Unlike omp's, `ast_edit` applies its
 * rewrites at once (pi has no `resolve` step): the replacements ast-grep reports are written into the files.
 * Pass the host's current environment explicitly (DMN-1825): Bun's default can be the launch-time environment.
 */

import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { isObject } from "@omfp/core";
import { Type } from "typebox";
import type { ThreadFeature } from "../feature.ts";

/** Matches one `ast_grep` call answers (omp's page size); `skip` pages further. */
const MATCH_LIMIT = 50;
/** Longest line of a change row. */
const ROW_CHARS = 120;

/** One match as `ast-grep run --json=stream` prints it, the parts used here. */
export interface AstMatch {
  file: string;
  text: string;
  /** 0-based. */
  line: number;
  column: number;
  captures: string | undefined;
  replacement: string | undefined;
  /** Byte offsets of the replaced text. */
  start: number;
  end: number;
}

/** The text of a metavariable capture: a `$$$` one's nodes without their separators. */
function captureText(value: unknown): string | undefined {
  if (isObject(value) && typeof value.text === "string") return value.text;
  if (!Array.isArray(value)) return undefined;
  return value
    .flatMap((node: unknown) =>
      isObject(node) && typeof node.text === "string" && node.text !== "," ? [node.text] : [],
    )
    .join(", ");
}

function parseMatch(line: string): AstMatch | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isObject(value) || typeof value.file !== "string" || typeof value.text !== "string") return undefined;
  const range = isObject(value.range) ? value.range : {};
  const start = isObject(range.start) ? range.start : {};
  const bytes = isObject(value.replacementOffsets)
    ? value.replacementOffsets
    : isObject(range.byteOffset)
      ? range.byteOffset
      : {};
  const meta = isObject(value.metaVariables) ? value.metaVariables : {};
  const captures = [
    ...Object.entries(isObject(meta.single) ? meta.single : {}),
    ...Object.entries(isObject(meta.multi) ? meta.multi : {}),
  ]
    .flatMap(([name, capture]) => {
      const text = captureText(capture);
      return text === undefined ? [] : [`${name}=${text.replace(/\s+/g, " ")}`];
    })
    .sort();
  return {
    file: value.file.replace(/^\.\//, ""),
    text: value.text,
    line: typeof start.line === "number" ? start.line : 0,
    column: typeof start.column === "number" ? start.column : 0,
    captures: captures.length > 0 ? captures.join(", ") : undefined,
    replacement: typeof value.replacement === "string" ? value.replacement : undefined,
    start: typeof bytes.start === "number" ? bytes.start : 0,
    end: typeof bytes.end === "number" ? bytes.end : 0,
  };
}

/** The paths and globs of a `path` list (`;`-separated): globs go to `--globs`, the search then starting at `.`. */
function targets(paths: readonly string[]): string[] {
  const plain = paths.filter((path) => !/[*?[{]/.test(path));
  const globs = paths.filter((path) => /[*?[{]/.test(path)).flatMap((glob) => ["--globs", glob]);
  return [...globs, "--", ...(plain.length > 0 ? plain : ["."])];
}

/** Runs `ast-grep run` with `args` in `cwd`; its matches in file and position order. */
export async function runAstGrep(
  binary: string,
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<AstMatch[]> {
  const child = Bun.spawn([binary, "run", "--json=stream", ...args], {
    cwd,
    env: { ...process.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    ...(signal === undefined ? {} : { signal }),
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (signal?.aborted === true) throw new Error("aborted");
  // Exit 1 without a word: nothing matched (a pattern that does not parse matches nothing either).
  if (code !== 0 && stderr.trim() !== "") throw new Error(stderr.trim());
  const matches = stdout.split("\n").flatMap((line) => (line.trim() === "" ? [] : (parseMatch(line) ?? [])));
  return matches.sort((a, b) => a.file.localeCompare(b.file) || a.start - b.start);
}

/** omp's code frame row: the marker and line number right-aligned in the gutter. */
function frameRow(marker: string, line: number, text: string, width: number): string {
  return `${`${marker}${line}`.padStart(width + 1, " ")}│${text}`;
}

function byFile(matches: readonly AstMatch[]): Map<string, AstMatch[]> {
  const files = new Map<string, AstMatch[]>();
  for (const match of matches) {
    const list = files.get(match.file);
    if (list === undefined) files.set(match.file, [match]);
    else list.push(match);
  }
  return files;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The `ast_grep` result of `matches` from `skip` on. */
export function grepResult(matches: readonly AstMatch[], skip: number) {
  const files = byFile(matches);
  const page = matches.slice(skip, skip + MATCH_LIMIT);
  const limitReached = matches.length > skip + MATCH_LIMIT;
  const lines: string[] = [];
  for (const [file, shown] of byFile(page)) {
    if (lines.length > 0) lines.push("");
    lines.push(`# ${file}`);
    const width = Math.max(...shown.map((match) => String(match.line + match.text.split("\n").length).length));
    for (const match of shown) {
      match.text.split("\n").forEach((text, index) => {
        lines.push(frameRow(index === 0 ? "*" : " ", match.line + 1 + index, text, width));
      });
      if (match.captures !== undefined) lines.push(`  meta: ${match.captures}`);
    }
  }
  const display = lines.join("\n");
  const details = {
    matchCount: matches.length,
    fileCount: files.size,
    limitReached,
    files: [...byFile(page).keys()],
    fileMatches: [...byFile(page)].map(([path, shown]) => ({ path, count: shown.length })),
    ...(page.length > 0 ? { displayContent: display } : {}),
    ...(limitReached ? { nextSkip: skip + page.length } : {}),
  };
  if (page.length === 0) return { text: "No matches found", details };
  const more = limitReached
    ? `\n\nResult limit reached; narrow path or use skip=${skip + page.length} for the next page.`
    : "";
  const total = `${plural(matches.length, "match", "matches")} in ${plural(files.size, "file", "files")}`;
  return { text: `${total}\n\n${display}${more}`, details };
}

/** Writes the replacements of `matches` (one file's, non-overlapping) into their files. */
async function applyReplacements(cwd: string, matches: readonly AstMatch[]): Promise<void> {
  for (const [file, changes] of byFile(matches)) {
    const path = isAbsolute(file) ? file : resolve(cwd, file);
    let bytes = await readFile(path);
    for (const change of [...changes].sort((a, b) => b.start - a.start)) {
      bytes = Buffer.concat([
        bytes.subarray(0, change.start),
        Buffer.from(change.replacement ?? ""),
        bytes.subarray(change.end),
      ]);
    }
    await writeFile(path, bytes);
  }
}

/** The `ast_edit` result of the applied `changes`, in the order the ops made them. */
export function editResult(changes: readonly AstMatch[]) {
  const files = byFile(changes);
  const model: string[] = [];
  const display: string[] = [];
  for (const [file, made] of files) {
    if (model.length > 0) {
      model.push("");
      display.push("");
    }
    const header = `# ${file} (${plural(made.length, "replacement", "replacements")})`;
    model.push(header);
    display.push(header);
    const width = Math.max(...made.map((change) => String(change.line + 1).length));
    for (const change of made) {
      const before = (change.text.split("\n", 1)[0] ?? "").slice(0, ROW_CHARS);
      const after = ((change.replacement ?? "").split("\n", 1)[0] ?? "").slice(0, ROW_CHARS);
      const at = `${change.line + 1}:${change.column + 1}`;
      model.push(`-${at} ${before}`, `+${at} ${after}`);
      display.push(frameRow("-", change.line + 1, before, width), frameRow("+", change.line + 1, after, width));
    }
  }
  const details = {
    totalReplacements: changes.length,
    filesTouched: files.size,
    fileReplacements: [...files].map(([path, made]) => ({ path, count: made.length })),
    applied: true,
    ...(changes.length > 0 ? { displayContent: display.join("\n") } : {}),
  };
  if (changes.length === 0) return { text: "No replacements made", details };
  const total = `Applied ${plural(changes.length, "replacement", "replacements")} in ${plural(files.size, "file", "files")}`;
  return { text: `${total}\n\n${model.join("\n")}`, details };
}

const grepParameters = Type.Object({
  pat: Type.String({ description: "ast pattern" }),
  path: Type.Optional(
    Type.String({
      description:
        'file, directory or glob to search; several as a semicolon-delimited list ("src; tests"). Omitted: the working directory',
    }),
  ),
  lang: Type.Optional(Type.String({ description: "language override, e.g. cpp for ambiguous .h files" })),
  skip: Type.Optional(Type.Integer({ minimum: 0, description: "matches to skip" })),
});

const editParameters = Type.Object({
  ops: Type.Array(
    Type.Object({
      pat: Type.String({ description: "ast pattern" }),
      out: Type.String({ description: "replacement template" }),
    }),
    { minItems: 1, description: "rewrite ops, applied in order" },
  ),
  paths: Type.Array(Type.String({ description: "file, directory or glob to rewrite" }), {
    minItems: 1,
    description: "files, directories or globs to rewrite",
  }),
});

const PATTERN_RULES = [
  "- `$NAME` captures one node; `$_` matches without binding; `$$$NAME` zero-or-more; `$$$` zero-or-more unbound.",
  "  Use `$$$NAME`, NOT `$$NAME` (invalid). Names UPPERCASE, whole node — `prefix$VAR` fails.",
  "- Same metavariable twice MUST match identical code (`$A == $A` matches `x == x`, not `x == y`).",
  "- Patterns MUST parse as a single AST node. Non-standalone → wrap: `class $_ { … }`.",
  "- TS: tolerate annotations — `async function $NAME($$$ARGS): $_ { $$$BODY }`.",
  "- A pattern that does not parse matches nothing: no matches is not proof of absence.",
].join("\n");

const GREP_DESCRIPTION = [
  "Structural code search via ast-grep. Use when syntax shape matters more than text (calls, declarations).",
  "Narrow each call to one language; `pat` is ONE AST pattern. Set `lang` when the extension is ambiguous.",
  PATTERN_RULES,
  "- Avoid repo-root scans: narrow `path` first.",
].join("\n");

const EDIT_DESCRIPTION = [
  "Structural AST-aware rewrites via ast-grep, APPLIED at once to the files. Use for codemods where text replace is",
  "unsafe; for one-off edits prefer the edit tool. Metavariables of `pat` substitute into `out`; delete with an empty",
  '`out`: `{"pat":"console.log($$$)","out":""}`. 1:1 substitution — no splitting or merging captures.',
  PATTERN_RULES,
].join("\n");

function failure(error: unknown) {
  return {
    content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
    details: {},
    isError: true,
  };
}

/** The `ast-grep` binary on PATH, if any (`sg` is not tried: on NixOS it is shadow-utils' `sg`). */
const binary = Bun.which("ast-grep");

export const astGrepFeature: ThreadFeature = {
  name: "ast-grep",
  extension(pi) {
    if (binary === null) return;
    pi.registerTool({
      name: "ast_grep",
      label: "AST Grep",
      description: GREP_DESCRIPTION,
      parameters: grepParameters,
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        try {
          const pattern = params.pat.trim();
          if (pattern === "") throw new Error("`pat` must be a non-empty pattern");
          const paths = (params.path ?? "")
            .split(";")
            .map((path) => path.trim())
            .filter((path) => path !== "");
          const lang = params.lang === undefined ? [] : ["--lang", params.lang];
          const matches = await runAstGrep(binary, ctx.cwd, ["--pattern", pattern, ...lang, ...targets(paths)], signal);
          const { text, details } = grepResult(matches, params.skip ?? 0);
          return { content: [{ type: "text" as const, text }], details };
        } catch (error) {
          return failure(error);
        }
      },
    });
    pi.registerTool({
      name: "ast_edit",
      label: "AST Edit",
      description: EDIT_DESCRIPTION,
      parameters: editParameters,
      // Rewrites of one reply run one at a time: each sees the files the previous one left.
      executionMode: "sequential",
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        try {
          const changes: AstMatch[] = [];
          for (const op of params.ops) {
            const args = ["--pattern", op.pat, "--rewrite", op.out, ...targets(params.paths)];
            // A match inside another one's replaced text is not rewritten (ast-grep's own rule); matches come in
            // file and offset order.
            const made: AstMatch[] = [];
            for (const match of await runAstGrep(binary, ctx.cwd, args, signal)) {
              const previous = made.at(-1);
              if (match.replacement === undefined) continue;
              if (previous !== undefined && previous.file === match.file && match.start < previous.end) continue;
              made.push(match);
            }
            await applyReplacements(ctx.cwd, made);
            changes.push(...made);
          }
          const { text, details } = editResult(changes);
          return { content: [{ type: "text" as const, text }], details };
        } catch (error) {
          return failure(error);
        }
      },
    });
  },
};
