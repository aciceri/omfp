/**
 * Requirement traceability (TST-040, TST-114), the TypeScript port of `cargo xtask spec-trace` for `docs/specs`:
 * every requirement ID a spec's table defines must be cited with `spec: <ID>` by a test or recipe that runs, and
 * every cited ID must be defined. A citation in a TypeScript file counts only inside a comment, never inside a string
 * literal. An ID defined by more than one row is an error (TST-122). Citations of `.skip`/`.todo` tests, of tests
 * skipped on a condition (`.skipIf`) without a `spec-platform:` line (TST-123), of justfile recipes `just ci` does not run and of justfile comments
 * outside any recipe are listed apart and count as none. An ID the specs' README lists as retired may be neither
 * defined nor cited. Sources (files under a `src/` folder) may name requirements anywhere, in comments, method
 * descriptions or other strings (`(TST-040)`), without citing them: each one named must be defined and not retired,
 * so a source never points to a row that is gone (TST-130).
 *
 * CLI, from `ui/`: `bun packages/devtools/src/spec-trace.ts [--specs docs/specs] [--scan <path>]…`; paths are
 * relative to the repository root, `--scan` defaults to `ui`, `.github` and `justfile`. Exits 1 on any error.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { lineOf, tokenize } from "./js-tokens.ts";

/** Requirement prefixes; decisions (`D-01`), spikes (`S-01`) and milestones (`M9`) are no requirements. */
const REQUIREMENT = String.raw`(?:ARC|ENV|DMN|PRT|UI|TRM|TST|AGT)-\d{3,4}|E2E-\d{2}`;

/** Requirement IDs defined in a spec document: the first cell of a table row. */
export function definedIds(markdown: string): string[] {
  return [...markdown.matchAll(new RegExp(String.raw`^\|\s*(${REQUIREMENT})\s*\|`, "gm"))].map(
    (match) => match[1] ?? "",
  );
}

/**
 * The requirement IDs more than one table row of the specs defines, each with its places (`file:line`): `files` are
 * the specs' names and contents. An ID means one behavior, so a second row needs an ID of its own (TST-122).
 */
export function duplicateDefinitions(files: [string, string][]): string[] {
  const places = new Map<string, string[]>();
  for (const [name, markdown] of files) {
    for (const [index, line] of markdown.split("\n").entries()) {
      for (const id of definedIds(line)) places.set(id, [...(places.get(id) ?? []), `${name}:${index + 1}`]);
    }
  }
  return [...places]
    .filter(([, where]) => where.length > 1)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([id, where]) => `${id} is defined more than once: ${where.join(", ")}`);
}

/** Requirement IDs cited in `text` through `spec: ID[, ID…]`. */
export function citedIds(text: string): string[] {
  return [...text.matchAll(/spec:\s*([A-Z0-9]+-\d+(?:\s*,\s*[A-Z0-9]+-\d+)*)/g)].flatMap((match) =>
    (match[1] ?? "").split(",").map((id) => id.trim()),
  );
}

/**
 * The retired IDs a spec README lists: the IDs and `A-001..A-004` ranges of its `Retired IDs:` paragraph (up to the
 * next list item or blank line).
 */
export function retiredIds(markdown: string): string[] {
  const paragraph = /Retired IDs:([\s\S]*?)(?:\n\s*(?:- |\n)|$)/.exec(markdown)?.[1] ?? "";
  const retired: string[] = [];
  for (const match of paragraph.matchAll(new RegExp(String.raw`(${REQUIREMENT})(?:\.\.(${REQUIREMENT}))?`, "g"))) {
    const first = match[1] ?? "";
    const last = match[2];
    if (last === undefined) {
      retired.push(first);
      continue;
    }
    const [prefix, from = ""] = first.split("-");
    const to = last.split("-")[1] ?? "";
    for (let number = Number(from); number <= Number(to); number++) {
      retired.push(`${prefix}-${String(number).padStart(from.length, "0")}`);
    }
  }
  return retired;
}

/** How a test runs: always, never (`.skip`/`.todo`), or unless a condition holds (`.skipIf`/`.if`/`.todoIf`). */
type Runs = "always" | "never" | "conditional";

/** What a test or suite is declared through: `test.skip`, `describe.skipIf()` (called with its condition), … */
function runsOf(callee: string, aliases: Map<string, Runs>): Runs {
  const alias = aliases.get(callee.replace(/\(\)$/, ""));
  if (alias !== undefined && callee.endsWith("()") === false) return alias;
  if (/^(?:test|it|describe)\.(?:skip|todo)$/.test(callee)) return "never";
  if (/^(?:test|it|describe)\.(?:skipIf|if|todoIf)\(\)$/.test(callee)) return "conditional";
  return "always";
}

const worst = (a: Runs, b: Runs): Runs => (a === "never" || b === "never" ? "never" : a === "always" ? b : a);

/** The platforms a `spec-platform:` line may name: values of `process.platform` CI runs the tests on. */
const PLATFORMS = new Set(["linux", "darwin"]);

/**
 * Requirement IDs cited in the comments of TypeScript `source`: `run`; `ignored` for those whose test right under the
 * citation (other comment lines between), or whose enclosing `describe`, is `.skip`/`.todo`; `conditional` for those
 * declared through `.skipIf`/`.if`/`.todoIf` (or a name bound to one, `const onBus = test.skipIf(…)`), which may skip
 * where CI runs them (TST-123). A `// spec-platform: linux` (or `darwin`) line in the citation's comment block states
 * that the condition only skips the test off that platform, where CI runs it: such a citation counts as run.
 */
export function sourceCitations(source: string): { run: string[]; ignored: string[]; conditional: string[] } {
  const lines = source.split("\n");
  const line = lineOf(source);
  const tokens = tokenize(source);
  const text = (index: number) => {
    const token = tokens[index];
    return token === undefined ? "" : source.slice(token.start, token.end);
  };
  const aliases = new Map<string, Runs>();
  for (const match of source.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*((?:test|it|describe)\.\w+)\s*(\()?/g)) {
    const runs = runsOf(`${match[2]}${match[3] === undefined ? "" : "()"}`, new Map());
    if (runs !== "always") aliases.set(match[1] ?? "", runs);
  }
  /** The open parentheses: how the call each belongs to runs. */
  const open: Runs[] = [];
  /** The callee of each open parenthesis, and of the last one closed (for `describe.skipIf(…)(…)`). */
  const callees: string[] = [];
  let closed = { at: -1, callee: "" };
  const run: string[] = [];
  const ignored: string[] = [];
  const conditional: string[] = [];
  for (const [index, token] of tokens.entries()) {
    const value = text(index);
    if (token.kind === "punct" && value === "(") {
      let callee = "";
      if (closed.at === index - 1) callee = `${closed.callee}()`;
      else {
        for (let back = index - 1; tokens[back]?.kind === "name"; back -= 2) {
          callee = callee === "" ? text(back) : `${text(back)}.${callee}`;
          if (text(back - 1) !== ".") break;
        }
      }
      callees.push(callee);
      open.push(runsOf(callee, aliases));
      continue;
    }
    if (token.kind === "punct" && value === ")") {
      if (open.length === 0) continue;
      open.pop();
      closed = { at: index, callee: callees.pop() ?? "" };
      continue;
    }
    if (token.kind !== "comment") continue;
    const ids = citedIds(value);
    if (ids.length === 0) continue;
    let runs = open.reduce(worst, "always");
    const block: string[] = [];
    for (let above = line(token.start) - 2; lines[above]?.trim().startsWith("//"); above--)
      block.push(lines[above] ?? "");
    for (const next of lines.slice(line(token.start) - 1)) {
      const code = next.trim();
      if (code.startsWith("//")) {
        block.push(code);
        continue;
      }
      const callee = /^([\w$]+(?:\.[\w$]+)*)\s*\(/.exec(code)?.[1] ?? "";
      const called = /^[\w$.]+\s*\([^()]*\)\s*\(/.test(code) ? `${callee}()` : callee;
      runs = worst(runs, runsOf(called, aliases));
      break;
    }
    const platform = block.some((comment) =>
      [...comment.matchAll(/spec-platform:\s*(\w+)/g)].some((match) => PLATFORMS.has(match[1] ?? "")),
    );
    if (runs === "conditional" && platform) runs = "always";
    ({ always: run, never: ignored, conditional })[runs].push(...ids);
  }
  return { run, ignored, conditional };
}

/** Requirement IDs named anywhere in `text` (comments, strings, code), each once, in order. */
export function mentionedIds(text: string): string[] {
  const named = new RegExp(String.raw`(?<![\w-])(?:${REQUIREMENT})(?![\w-])`, "g");
  return [...new Set([...text.matchAll(named)].map((match) => match[0]))];
}

/** Whether `path` (relative, `/` separators) is a source file whose mentions of requirements are checked (TST-130). */
export function isSource(path: string): boolean {
  return /(^|\/)src\//.test(path) && !/\.test\.tsx?$/.test(path);
}

/** A recipe of the justfile: what it depends on and the requirements its comment block and body cite. */
export interface Recipe {
  dependencies: string[];
  cited: string[];
}

/** A justfile as `spec-trace` reads it. */
export interface Justfile {
  recipes: Map<string, Recipe>;
  /** Requirements cited outside any recipe's comment block or body. */
  loose: string[];
  /** The recipes `just ci` runs: the words of `ci_recipes := "…"`. */
  ciRecipes: string[];
}

/** The recipes a dependency list names: each bare name, and the first name of each `(recipe args…)`; strings skipped. */
function dependencies(list: string): string[] {
  const names: string[] = [];
  let depth = 0;
  let named = false;
  let quote: string | undefined;
  let word = "";
  for (const c of `${list} `) {
    if (quote !== undefined) {
      if (c === quote) quote = undefined;
      continue;
    }
    if (/[\p{L}\p{N}_-]/u.test(c)) {
      word += c;
      continue;
    }
    if (word !== "" && (depth === 0 || (depth === 1 && !named))) {
      names.push(word);
      named = depth === 1;
    }
    word = "";
    if (c === '"' || c === "'") quote = c;
    else if (c === "(") {
      named &&= depth !== 0;
      depth++;
    } else if (c === ")") depth = Math.max(0, depth - 1);
  }
  return names;
}

/**
 * Reads the recipes of a justfile: a recipe's citations are those of the comment lines right above it (attributes
 * between them) and of its header and body.
 */
export function parseJustfile(source: string): Justfile {
  const header = /^@?([A-Za-z_][\w-]*)[^:]*:(.*)$/;
  const assignment = /^(?:export\s+|alias\s+)?[\w-]+\s*:=/;
  const ciRecipes = /^ci_recipes\s*:=\s*"([^"]*)"/;
  const justfile: Justfile = { recipes: new Map(), loose: [], ciRecipes: [] };
  let pending: string[] = [];
  let current: Recipe | undefined;
  for (const line of source.split(/\r?\n/)) {
    if (line.startsWith(" ") || line.startsWith("\t")) {
      (current?.cited ?? justfile.loose).push(...citedIds(line));
      continue;
    }
    if (line.trim() === "") {
      justfile.loose.push(...pending.splice(0));
      continue;
    }
    current = undefined;
    if (line.startsWith("#")) {
      pending.push(...citedIds(line));
      continue;
    }
    if (line.startsWith("[")) continue;
    const ci = ciRecipes.exec(line);
    if (ci !== null) justfile.ciRecipes = (ci[1] ?? "").split(/\s+/).filter((word) => word !== "");
    const recipe = header.exec(line);
    if (recipe !== null && !assignment.test(line)) {
      pending.push(...citedIds(line));
      current = { dependencies: dependencies(recipe[2] ?? ""), cited: pending };
      pending = [];
      justfile.recipes.set(recipe[1] ?? "", current);
    } else {
      justfile.loose.push(...pending.splice(0), ...citedIds(line));
    }
  }
  justfile.loose.push(...pending);
  return justfile;
}

/** The recipes `just ci` runs: `ci`, `ci_recipes` and everything they depend on. */
export function runByCi(justfile: Justfile): Set<string> {
  const run = new Set<string>();
  const pending = [...justfile.ciRecipes, "ci"];
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    const recipe = justfile.recipes.get(name);
    if (recipe === undefined || run.has(name)) continue;
    run.add(name);
    pending.push(...recipe.dependencies);
  }
  return run;
}

/** The requirements a justfile cites: `run`, and `notRun` with why (the recipe `just ci` does not run, or none). */
export function justfileCitations(justfile: Justfile): { run: string[]; notRun: [string, string][] } {
  const ci = runByCi(justfile);
  const run: string[] = [];
  const notRun: [string, string][] = [];
  for (const name of [...justfile.recipes.keys()].sort()) {
    const cited = justfile.recipes.get(name)?.cited ?? [];
    if (ci.has(name)) run.push(...cited);
    else notRun.push(...cited.map((id): [string, string] => [id, `recipe ${name}, not run by \`just ci\``]));
  }
  notRun.push(...justfile.loose.map((id): [string, string] => [id, "no recipe"]));
  return { run, notRun };
}

/** Each requirement with the places citing it. */
export type Citations = Map<string, Set<string>>;

/** Result of tracing: which files cite each requirement, and what is wrong. */
export interface Report {
  citations: Citations;
  /** Citations that are no coverage: tests that never or not surely run, recipes `just ci` does not run (TST-114). */
  notRun: Citations;
  errors: string[];
}

/** Each requirement named by a source file (TST-130) with the files naming it. */
export type Mentions = Map<string, Set<string>>;

const sorted = (values: Iterable<string>) => [...values].sort();

/**
 * Cross-checks definitions and citations: every defined requirement needs a citation, every cited ID a definition;
 * `notRun` citations count as none; a retired ID may be neither defined nor cited. Every ID a source names
 * (`mentions`) must be defined and not retired (TST-130).
 */
export function trace(
  defined: Set<string>,
  citations: Citations,
  notRun: Citations,
  retired: Set<string> = new Set(),
  mentions: Mentions = new Map(),
): Report {
  const errors: string[] = [];
  for (const id of sorted(mentions.keys())) {
    const places = sorted(mentions.get(id) ?? []).join(", ");
    if (retired.has(id)) errors.push(`${id} is retired but named in ${places}`);
    else if (!defined.has(id)) errors.push(`${id} is named in ${places} but defined in no spec`);
  }
  const cited = new Map<string, Set<string>>();
  for (const [id, places] of [...citations, ...notRun]) cited.set(id, new Set([...(cited.get(id) ?? []), ...places]));
  for (const id of sorted(cited.keys())) {
    const places = sorted(cited.get(id) ?? []).join(", ");
    if (retired.has(id)) errors.push(`${id} is retired but cited in ${places}`);
    else if (!defined.has(id)) errors.push(`${id} is cited in ${places} but defined in no spec`);
  }
  for (const id of sorted(defined)) {
    if (retired.has(id)) errors.push(`${id} is retired but defined in a spec`);
    else if (!citations.has(id)) {
      const places = notRun.get(id);
      const note = places === undefined ? "" : ` (cited only where nothing runs: ${sorted(places).join(", ")})`;
      errors.push(`${id} has no test${note}`);
    }
  }
  return { citations, notRun, errors };
}

/** Whether `path` may cite requirements: a TypeScript source or a justfile. */
function citing(path: string): boolean {
  return /\.tsx?$/.test(path) || basename(path) === "justfile";
}

/**
 * Files scanned for citations under `root`: each of `scan` (relative to `root`) that is a TypeScript source or a
 * justfile, or such files below it, outside `node_modules/`, `dist/` and hidden directories but `.github/`; sorted,
 * relative to `root`, with `/` separators. Missing paths are left out.
 */
export function citingFiles(root: string, scan: string[]): string[] {
  const found: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        // Dependencies, build output and hidden directories other than `.github` hold no citations of ours.
        const name = entry.name;
        if (name !== "node_modules" && name !== "dist" && (!name.startsWith(".") || name === ".github")) walk(path);
      } else if (entry.isFile() && citing(path)) found.push(path);
    }
  };
  for (const path of scan.map((path) => resolve(root, path))) {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat?.isDirectory()) walk(path);
    else if (stat?.isFile() && citing(path)) found.push(path);
  }
  return sorted(new Set(found.map((path) => relative(root, path).split(sep).join("/"))));
}

function add(citations: Citations, id: string, place: string): void {
  const places = citations.get(id) ?? new Set();
  places.add(place);
  citations.set(id, places);
}

/** Traces the repository at `root` against the specs in `specs`, reading the citations of `scan`. */
export function run(root: string, specs: string, scan: string[]): Report {
  const directory = resolve(root, specs);
  const defined = new Set<string>();
  let retired: string[] = [];
  const documents: [string, string][] = [];
  for (const name of readdirSync(directory)
    .filter((name) => name.endsWith(".md"))
    .sort()) {
    const markdown = readFileSync(join(directory, name), "utf8");
    documents.push([name, markdown]);
    for (const id of definedIds(markdown)) defined.add(id);
    if (name === "README.md") retired = retiredIds(markdown);
  }
  const citations: Citations = new Map();
  const notRun: Citations = new Map();
  const mentions: Mentions = new Map();
  for (const file of citingFiles(root, scan)) {
    const source = readFileSync(join(root, file), "utf8");
    if (isSource(file)) for (const id of mentionedIds(source)) add(mentions, id, file);
    if (basename(file) === "justfile") {
      const cited = justfileCitations(parseJustfile(source));
      for (const id of cited.run) add(citations, id, file);
      for (const [id, why] of cited.notRun) add(notRun, id, `${file} (${why})`);
    } else {
      const cited = sourceCitations(source);
      for (const id of cited.run) add(citations, id, file);
      for (const id of cited.ignored) add(notRun, id, `${file} (a test that never runs)`);
      for (const id of cited.conditional) add(notRun, id, `${file} (a test skipped on a condition, no spec-platform)`);
    }
  }
  const report = trace(defined, citations, notRun, new Set(retired), mentions);
  report.errors.unshift(...duplicateDefinitions(documents));
  return report;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      root: { type: "string", default: resolve(import.meta.dir, "../../../..") },
      specs: { type: "string", default: "docs/specs" },
      scan: { type: "string", multiple: true, default: ["ui", ".github", "justfile"] },
    },
  });
  const report = run(values.root, values.specs, values.scan);
  for (const id of sorted(report.citations.keys())) {
    console.log(`${id.padEnd(8)} ${sorted(report.citations.get(id) ?? []).join(", ")}`);
  }
  for (const id of sorted(report.notRun.keys())) {
    console.log(`not run: ${id.padEnd(8)} ${sorted(report.notRun.get(id) ?? []).join(", ")}`);
  }
  for (const error of report.errors) console.error(`error: ${error}`);
  process.exitCode = report.errors.length === 0 ? 0 : 1;
}
