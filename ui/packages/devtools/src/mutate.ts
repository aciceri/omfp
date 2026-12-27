/**
 * Mutation testing with Bun (TST-121), in place of `cargo-mutants`: mutates the operators of one TypeScript source
 * (equality, comparison, logical, arithmetic, update, `!`, `true`/`false`). For each mutant it runs `bun test --bail`
 * on a focused file when configured, then the whole selection. The first failing test ends the run. Only a
 * mutant that passes both can survive (TST-135, TST-138). Each job runs in a throwaway copy of `ui/` with its
 * `node_modules` linked and the rest of the repository linked beside it. The mutant replaces the file in that copy,
 * so the repository is never written and workers the tests start load the mutant too.
 *
 * Before any mutant, the unmutated tests run once in every job's copy, all at once (TST-134): tests that fail under the
 * load the mutants will run in say nothing about a mutant, and would count as a kill of each.
 *
 * A mutant that does not transpile, or transpiles to the same JavaScript as the original (a `!` non-null assertion, an
 * operator inside a type), is no mutant and is left out, and so are `<`/`>` not spaced on both sides (a type's angle
 * brackets in formatted code). A run past the timeout counts as killed.
 *
 * CLI, from `ui/`: `bun packages/devtools/src/mutate.ts --file <source> --test <test file or folder>… [--jobs 2]
 * [--timeout <seconds>]`. Exits 1 when a mutant survives or the tests fail without any mutant.
 */

import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { lineOf, tokenize } from "./js-tokens.ts";

/** Each mutated operator and what it becomes. */
const OPERATORS: Record<string, string> = {
  "===": "!==",
  "!==": "===",
  "==": "!=",
  "!=": "==",
  "<": "<=",
  "<=": "<",
  ">": ">=",
  ">=": ">",
  "&&": "||",
  "||": "&&",
  "??": "&&",
  "+": "-",
  "-": "+",
  "*": "/",
  "/": "*",
  "%": "*",
  "++": "--",
  "--": "++",
  "+=": "-=",
  "-=": "+=",
  "!": "",
  true: "false",
  false: "true",
};

/** One change to the source: `replacement` in place of `source.slice(start, end)`. */
export interface Mutant {
  readonly start: number;
  readonly end: number;
  readonly original: string;
  readonly replacement: string;
  /** 1-based line of the change in the source. */
  readonly line: number;
}

/** The source with `mutant` applied. */
export function applyMutant(source: string, mutant: Mutant): string {
  return source.slice(0, mutant.start) + mutant.replacement + source.slice(mutant.end);
}

/** The loader Bun uses for `path`. */
export function loaderOf(path: string): "ts" | "tsx" | "js" | "jsx" {
  const extension = extname(path).slice(1);
  return extension === "tsx" || extension === "js" || extension === "jsx" ? extension : "ts";
}

/**
 * The mutants of `source` (loaded as `loader`): one per mutable operator or boolean outside comments, strings and
 * regular expressions, whose JavaScript differs from the original's and transpiles.
 */
export function mutants(source: string, loader: "ts" | "tsx" | "js" | "jsx" = "ts"): readonly Mutant[] {
  const transpiler = new Bun.Transpiler({ loader });
  const javascript = (code: string) => {
    try {
      return transpiler.transformSync(code);
    } catch {
      return undefined;
    }
  };
  const original = javascript(source);
  const line = lineOf(source);
  const found: Mutant[] = [];
  for (const token of tokenize(source)) {
    if (token.kind !== "punct" && token.kind !== "name") continue;
    const text = source.slice(token.start, token.end);
    const replacement = Object.hasOwn(OPERATORS, text) ? OPERATORS[text] : undefined;
    if (replacement === undefined) continue;
    // Formatted code spaces a comparison on both sides and a type's angle brackets on neither (`Map<K, V>`).
    const spaced = /\s/.test(source[token.start - 1] ?? "") && /\s/.test(source[token.end] ?? "");
    if (/^[<>]=?$/.test(text) && !spaced) continue;
    const mutant = { start: token.start, end: token.end, original: text, replacement, line: line(token.start) };
    const mutated = javascript(applyMutant(source, mutant));
    if (mutated !== undefined && mutated !== original) found.push(Object.freeze(mutant));
  }
  return Object.freeze(found);
}

/** How one mutant's run ended: a test failed, every test passed, or the run was stopped at its time limit. */
export type Outcome = "killed" | "survived" | "timeout";

/** How many of `outcomes` are of each kind. */
export function tally(outcomes: readonly Outcome[]): Record<Outcome, number> {
  const count = (kind: Outcome) => outcomes.filter((outcome) => outcome === kind).length;
  return { killed: count("killed"), survived: count("survived"), timeout: count("timeout") };
}

interface Limits {
  readonly jobs: number;
  readonly timeoutMs: number;
}

interface Options extends Limits {
  /** The `ui/` folder the tests run in. */
  readonly root: string;
  /** The source to mutate, relative to `root`. */
  readonly file: string;
  /** The tests, relative to `root`. */
  readonly tests: readonly string[];
  /** A quick test of this module, before its full selection (TST-138). */
  readonly first?: string;
}

/** NaN jobs would start no tests at all. An overflowing timer can stop a test immediately. */
function invalidLimits({ jobs, timeoutMs }: Limits): string | undefined {
  if (!Number.isSafeInteger(jobs) || jobs < 1)
    return "No tests ran. Set --jobs to a positive whole number that can be represented exactly.";
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)
    return "No tests ran. Set --timeout between 0 and 2147483.647 seconds. Zero selects automatic timing.";
  return undefined;
}

/** The two mutation commands use the same limits and exit status for a usage error. */
export function cliLimits(jobs: string, seconds = "0"): Limits {
  const limits = { jobs: Number(jobs), timeoutMs: seconds.trim() === "" ? Number.NaN : Number(seconds) * 1000 };
  const reason = invalidLimits(limits);
  if (reason === undefined) return Object.freeze(limits);
  console.error(reason);
  process.exit(2);
}

/**
 * A throwaway copy of the repository for one job: `ui/` copied without its top-level `node_modules` (a symlink to the
 * real one; the packages' own `node_modules` hold relative links, copied as they are, so workspace packages resolve
 * inside the copy) and every other entry of the repository linked, so relative paths out of `ui/` still resolve.
 */
function sandbox(root: string): string {
  const repository = dirname(root);
  const copy = mkdtempSync(join(tmpdir(), "omfp-mutants-"));
  for (const entry of readdirSync(repository)) {
    if (entry !== basename(root)) symlinkSync(join(repository, entry), join(copy, entry));
  }
  const modules = join(root, "node_modules");
  cpSync(root, join(copy, basename(root)), {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => src !== modules,
  });
  symlinkSync(modules, join(copy, basename(root), "node_modules"));
  return join(copy, basename(root));
}

/** Runs the tests once in `root`, to their first failure; `undefined` exit code on timeout. */
async function runTests(options: Options, root: string): Promise<{ code: number | undefined; ms: number }> {
  const started = performance.now();
  const elapsed = () => performance.now() - started;
  // Bun discovers files in its own order. A separate first invocation puts the fast failure first even
  // when the selected directory also contains whole-daemon tests. Both share the original deadline.
  const groups = options.first ? [[options.first], options.tests] : [options.tests];
  for (const tests of groups) {
    const remaining = options.timeoutMs - elapsed();
    if (remaining <= 0) return { code: undefined, ms: elapsed() };
    const child = Bun.spawn([process.execPath, "test", "--bail", ...tests], {
      cwd: root,
      stdout: "ignore",
      stderr: "ignore",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, remaining);
    const code = await child.exited;
    clearTimeout(timer);
    if (timedOut || code !== 0) return { code: timedOut ? undefined : code, ms: elapsed() };
  }
  return { code: 0, ms: elapsed() };
}

/**
 * Runs the tests without a mutant in every job's sandbox at once, then every mutant of `options.file`, `options.jobs`
 * at a time, each job in a sandbox of its own; `undefined` when one of the clean runs fails. The timeout of a mutant's
 * run is `options.timeoutMs`, or three times the slowest clean run's and at least 10 s when it is 0.
 */
export async function mutate(
  { tests, ...settings }: Options,
  onOutcome: (mutant: Mutant, outcome: Outcome) => void = () => {},
): Promise<{ readonly mutants: readonly Mutant[]; readonly outcomes: readonly Outcome[] } | undefined> {
  const options = Object.freeze({ ...settings, tests: Object.freeze([...tests]) });
  const invalid = invalidLimits(options);
  if (invalid !== undefined) throw new RangeError(invalid);
  const source = readFileSync(join(options.root, options.file), "utf8");
  const all = mutants(source, loaderOf(options.file));
  const outcomes: Outcome[] = [];
  const sandboxes = Array.from({ length: Math.max(1, Math.min(options.jobs, all.length)) }, () =>
    sandbox(options.root),
  );
  try {
    const patient = { ...options, timeoutMs: options.timeoutMs || 600_000 };
    const clean = await Promise.all(sandboxes.map((root) => runTests(patient, root)));
    if (clean.some((run) => run.code !== 0)) return undefined;
    // A mutant may loop forever: by default allow it three times the slowest clean run, never less than 10 s.
    const slowest = Math.max(...clean.map((run) => run.ms));
    const timed = { ...options, timeoutMs: options.timeoutMs || Math.max(10_000, 3 * slowest) };
    let next = 0;
    const job = async (root: string) => {
      const path = join(root, options.file);
      for (let index = next++; index < all.length; index = next++) {
        const mutant = all[index];
        if (mutant === undefined) break;
        writeFileSync(path, applyMutant(source, mutant));
        const { code } = await runTests(timed, root);
        writeFileSync(path, source);
        const outcome = code === undefined ? "timeout" : code === 0 ? "survived" : "killed";
        outcomes[index] = outcome;
        onOutcome(mutant, outcome);
      }
    };
    await Promise.all(sandboxes.map(job));
  } finally {
    for (const root of sandboxes) rmSync(dirname(root), { recursive: true, force: true });
  }
  // Jobs finish out of order. An array with a hole can still have the expected length.
  const finished = outcomes.reduce((n) => n + 1, 0);
  if (finished !== all.length || outcomes.length !== all.length) {
    throw new Error(`Expected one result per mutant. Got ${finished} for ${all.length}. No score. Rerun the tests.`);
  }
  return Object.freeze({ mutants: all, outcomes: Object.freeze(outcomes) });
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      file: { type: "string" },
      test: { type: "string", multiple: true },
      jobs: { type: "string", default: "2" },
      timeout: { type: "string", default: "0" },
    },
  });
  const tests = [...(values.test ?? []), ...positionals];
  if (values.file === undefined || tests.length === 0) {
    console.error("usage: mutate.ts --file <source> --test <test>… [--jobs 2] [--timeout <seconds>]");
    process.exit(2);
  }
  const root = process.cwd();
  const file = relative(root, resolve(values.file));
  const options = { root, file, tests, ...cliLimits(values.jobs, values.timeout) };
  const lines = readFileSync(file, "utf8").split("\n");
  const result = await mutate(options, (mutant, outcome) => {
    if (outcome !== "survived") return;
    const shown = mutant.replacement === "" ? `drop ${mutant.original}` : `${mutant.original} → ${mutant.replacement}`;
    console.log(`survived: ${file}:${mutant.line}  ${shown}  | ${lines[mutant.line - 1]?.trim()}`);
  });
  if (result === undefined) {
    console.error(`the tests fail without any mutant, up to ${options.jobs} at a time: bun test ${tests.join(" ")}`);
    process.exit(1);
  }
  const { killed, timeout, survived } = tally(result.outcomes);
  console.log(`${result.mutants.length} mutants: ${killed} killed, ${timeout} timed out, ${survived} survived`);
  process.exitCode = survived === 0 ? 0 : 1;
}
