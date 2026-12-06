/**
 * Requirement traceability (TST-040, TST-114), the TypeScript port of `cargo xtask spec-trace` for `docs/specs`:
 * every requirement ID a spec's table defines must be cited with `spec: <ID>` by a test or recipe that runs, and
 * every cited ID must be defined. A citation in a TypeScript file counts only inside a comment, never inside a string
 * literal. An ID defined by more than one row is an error (TST-122). Citations of `.skip`/`.todo` tests, of tests
 * skipped on a condition (`.skipIf`) without a `spec-platform:` line (TST-123), of justfile recipes `just ci` does not run and of justfile comments
 * outside any recipe are listed apart and count as none. Markers detached from a Bun test declaration or in files
 * not selected by CI also count as none. An ID the specs' README lists as retired may be neither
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

type Registration = {
  suite: boolean;
  modifier?: string;
  condition?: string;
  fileScope?: boolean;
  args?: number;
};

/** A tiny boolean evaluator for the guards used by the tests, not a JS evaluator. Unknown facts stay unknown. */
function conditionOn(
  source: string,
  platform: string,
  binding: ((name: string) => string | undefined) | undefined,
  depth = 0,
): boolean | undefined {
  if (depth > 12) return undefined;
  const tokens = tokenize(source);
  const values = tokens.map(({ start, end }) => source.slice(start, end));
  const recur = (parts: string[]) => conditionOn(parts.join(" "), platform, binding, depth + 1);
  let nesting = 0;
  let or = -1;
  let and = -1;
  for (const [index, value] of values.entries()) {
    if (value === "(" || value === "[" || value === "{") nesting++;
    else if (value === ")" || value === "]" || value === "}") nesting--;
    else if (nesting === 0 && value === "||") or = index;
    else if (nesting === 0 && value === "&&") and = index;
    else if (nesting === 0 && (value === "?" || value === "??" || value === "," || value === "=")) return undefined;
  }
  if (or !== -1 || and !== -1) {
    const split = or === -1 ? and : or;
    const decisive = or !== -1;
    const left = recur(values.slice(0, split));
    const right = recur(values.slice(split + 1));
    return left === decisive || right === decisive ? decisive : left === right ? left : undefined;
  }
  const expr = values.join(" ");
  const compare = /^process \. platform (===|!==) ["'](\w+)["']$/.exec(expr);
  if (compare !== null) return binding === undefined ? undefined : (platform === compare[2]) === (compare[1] === "===");
  if (expr === "true" || expr === "false") return expr === "true";
  if (values[0] === "(" && values.at(-1) === ")") return recur(values.slice(1, -1));
  if (/^! (?:[\w$]+|\(.*\))$/.test(expr)) {
    const nested = recur(values.slice(1));
    return nested === undefined ? undefined : !nested;
  }
  const bound = /^[$\w]+$/.test(expr) ? binding?.(expr) : undefined;
  return bound === undefined ? undefined : conditionOn(bound, platform, binding, depth + 1);
}

/** The simple, single-line const bindings allowed in platform guards. */
function constant(
  source: string,
  name: string,
  exported: boolean,
  accept = (_offset: number) => true,
): string | undefined {
  if (!/^[$\w]+$/.test(name)) return undefined;
  const declaration = new RegExp(String.raw`^${exported ? "export " : ""}const ([$\w]+)\s*=\s*([^;\n]+);`, "gm");
  const found = [...source.matchAll(declaration)].filter((match) => match[1] === name && accept(match.index));
  return found.length === 1 ? found[0]?.[2] : undefined;
}

/** Only an inline array with an explicit row proves that .each registers at least one test. */
function hasRows(source: string): boolean {
  const values = tokenize(source)
    .filter((token) => token.kind !== "comment")
    .map((token) => source.slice(token.start, token.end));
  if (values[0] !== "[") return false;
  let depth = 1;
  let rowStart = true;
  let hasRow = false;
  for (let index = 1; index < values.length; index++) {
    const value = values[index] ?? "";
    if (depth === 1 && value === "]") {
      const suffix = values.slice(index + 1);
      if (suffix.at(-1) === ",") suffix.pop();
      return hasRow && (suffix.length === 0 || suffix.join(" ") === "as const");
    }
    if (depth === 1) {
      if (rowStart && value !== "," && value !== "...") hasRow = true;
      rowStart = value === ",";
    }
    if (["(", "[", "{"].includes(value)) depth++;
    if ([")", "]", "}"].includes(value)) depth--;
  }
  return false;
}

/**
 * A citation must directly precede a test registration (comments between them are fine), not a helper or suite.
 * Include the restrictions on any enclosing suites. A platform label counts only if CI selects this file on that
 * platform and the test and every enclosing suite can be shown to run there (TST-114, TST-123).
 */
export function sourceCitations(
  source: string,
  platforms: readonly string[] = ["linux"],
  readImport: (path: string) => string | undefined = () => undefined,
  jsx = false,
): { run: string[]; ignored: string[]; conditional: string[]; orphaned: string[] } {
  const line = lineOf(source);
  const tokens = tokenize(source, jsx);
  const text = (index: number) => {
    const token = tokens[index];
    return token === undefined ? "" : source.slice(token.start, token.end);
  };
  const closing = new Map<number, number>();
  const opening = new Map<number, number>();
  const fileScope = new Set<number>();
  const open: number[] = [];
  const braces: number[] = [];
  const bodyEnds = new Map<number, number>();
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    if (depth === 0) fileScope.add(token.start);
    if (token.kind !== "punct") continue;
    const value = text(index);
    if (["(", "[", "{"].includes(value)) depth++;
    if ([")", "]", "}"].includes(value)) depth--;
    if (value === "{") braces.push(index);
    if (value === "}") {
      const start = braces.pop();
      if (start !== undefined) bodyEnds.set(start, index);
    }
    if (value === "(") open.push(index);
    if (value === ")") {
      const start = open.pop();
      if (start !== undefined) {
        closing.set(start, index);
        opening.set(index, start);
      }
    }
  }
  const imports = new Map<string, { from: string; member: string }>();
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== "name" || text(index) !== "import" || text(index + 1) !== "{") continue;
    const end = tokens.findIndex((part, at) => at > index && part.kind === "punct" && text(at) === "}");
    const target = text(end + 2);
    if (end === -1 || text(end + 1) !== "from" || tokens[end + 2]?.kind !== "string") continue;
    const bindings = tokens
      .slice(index + 2, end)
      .filter((part) => part.kind !== "comment")
      .map(({ start, end }) => source.slice(start, end))
      .join(" ");
    for (const item of bindings.split(",")) {
      const match = /^\s*([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(item);
      const member = match?.[1];
      if (member !== undefined) imports.set(match?.[2] ?? member, { from: target.slice(1, -1), member });
    }
  }
  const aliases = new Map<string, Registration>();
  const registration = (index: number): Registration | undefined => {
    const base = text(index);
    const alias = aliases.get(base);
    if (alias !== undefined && text(index + 1) === "(") return { ...alias, args: index + 1 };
    const imported = imports.get(base);
    if (
      imported?.from !== "bun:test" ||
      !/^(test|it|describe)$/.test(imported.member) ||
      [".", "?."].includes(text(index - 1))
    )
      return undefined;
    const suite = imported.member === "describe";
    if (text(index + 1) === "(") return { suite, args: index + 1 };
    if (text(index + 1) !== ".") return undefined;
    const modifier = text(index + 2);
    if (/^(skip|todo|only|concurrent|serial)$/.test(modifier)) {
      return text(index + 3) === "(" ? { suite, modifier, args: index + 3 } : { suite, modifier };
    }
    const end = closing.get(index + 3);
    if (end === undefined || !/^(if|skipIf|todoIf|each)$/.test(modifier)) return undefined;
    const condition = tokens
      .slice(index + 4, end)
      .filter((token) => token.kind !== "comment")
      .map(({ start, end }) => source.slice(start, end))
      .join(" ");
    const start = tokens[index]?.start ?? -1;
    const result = { suite, modifier, condition, fileScope: fileScope.has(start) };
    return text(end + 1) === "(" ? { ...result, args: end + 1 } : result;
  };
  const suites = new Map<number, Registration>();
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== "name") continue;
    if (text(index) === "const" && text(index + 2) === "=") {
      const alias = registration(index + 3);
      if (alias !== undefined && alias.args === undefined) aliases.set(text(index + 1), alias);
    }
    const call = registration(index);
    if (call?.suite && call.args !== undefined) suites.set(call.args, call);
  }
  const binding = (name: string) => {
    const local = constant(source, name, false, (offset) => fileScope.has(offset));
    if (local !== undefined) return local;
    const entry = imports.get(name);
    if (!entry?.from.startsWith("./") && !entry?.from.startsWith("../")) return undefined;
    const imported = readImport(entry.from);
    // Do not resolve a name in an imported expression against the test file's own bindings.
    const value = imported === undefined ? undefined : constant(imported, entry.member, true);
    return value !== undefined && /^process\.platform\s*(?:===|!==)\s*["']\w+["']$/.test(value) ? value : undefined;
  };
  const suiteBody = (brace: number): Registration | undefined => {
    const args = open.at(-1) ?? -1;
    const suite = suites.get(args);
    if (suite === undefined || text(brace - 1) === "=>") return suite;

    // The function must be the callback argument itself, not a subexpression whose value is passed instead.
    const end = bodyEnds.get(brace);
    const callEnd = closing.get(args);
    if (end === undefined || (callEnd !== end + 1 && !(callEnd === end + 2 && text(end + 1) === ","))) {
      return undefined;
    }
    // A direct function expression starts after the argument separator, possibly with a name.
    const params = opening.get(brace - 1);
    if (params === undefined) return undefined;
    let keyword = params - 1;
    if (text(keyword) !== "function" && tokens[keyword]?.kind === "name") keyword--;
    if (text(keyword) !== "function") return undefined;
    const before = keyword - (text(keyword - 1) === "async" ? 2 : 1);
    return text(before) === "," ? suite : undefined;
  };
  const result = {
    run: [] as string[],
    ignored: [] as string[],
    conditional: [] as string[],
    orphaned: [] as string[],
  };
  const onOwnLine = (start: number) => source.slice(source.lastIndexOf("\n", start - 1) + 1, start).trim() === "";
  const scopes: (Registration | undefined)[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token?.kind === "punct") {
      const value = text(index);
      if (value === "(") open.push(index);
      if (value === ")") open.pop();
      if (value === "{") scopes.push(suiteBody(index));
      if (value === "}") scopes.pop();
    }
    if (token?.kind !== "comment") continue;
    const block = [text(index)];
    const ownLine = onOwnLine(token.start);
    let last = token.end;
    while (
      ownLine &&
      tokens[index + 1]?.kind === "comment" &&
      !/\n\s*\n/.test(source.slice(last, tokens[index + 1]?.start))
    ) {
      index++;
      block.push(text(index));
      last = tokens[index]?.end ?? last;
    }
    const ids = block.flatMap(citedIds);
    if (ids.length === 0) continue;
    const call = registration(index + 1);
    const next = tokens[index + 1];
    if (
      !ownLine ||
      next === undefined ||
      line(next.start) !== line(last) + 1 ||
      open.length !== scopes.length ||
      scopes.some((scope) => scope === undefined) ||
      call === undefined ||
      call.suite ||
      call.args === undefined ||
      !closing.has(call.args)
    ) {
      result.orphaned.push(...ids);
      continue;
    }
    const calls = [...scopes.filter((scope) => scope !== undefined), call];
    if (
      calls.some(
        ({ modifier, condition }) =>
          modifier === "skip" || modifier === "todo" || (modifier === "each" && !hasRows(condition ?? "")),
      )
    ) {
      result.ignored.push(...ids);
      continue;
    }
    const guarded = calls.filter(({ modifier }) => modifier === "if" || modifier === "skipIf" || modifier === "todoIf");
    const passes =
      guarded.length === 0 ||
      block.some((comment) => {
        const platform = /^\/\/\s*spec-platform:\s*(\w+)\s*$/.exec(comment)?.[1];
        return (
          platform !== undefined &&
          platforms.includes(platform) &&
          guarded.every(
            ({ modifier, condition, fileScope }) =>
              // Do not assume a nested guard sees the file's bindings rather than a local declaration or parameter.
              conditionOn(condition ?? "", platform, fileScope ? binding : undefined) === (modifier === "if"),
          )
        );
      });
    result[passes ? "run" : "conditional"].push(...ids);
  }
  return result;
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
  header: string;
  body: string[];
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
      current?.body.push(line.trim());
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
      current = { dependencies: dependencies(recipe[2] ?? ""), cited: pending, header: recipe[2] ?? "", body: [] };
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
  return recipeGraph(justfile, [...justfile.ciRecipes, "ci"]);
}

function recipeGraph(justfile: Justfile, pending: string[]): Set<string> {
  const run = new Set<string>();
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

/** Bun's default test discovery names. A TS test need not be under a directory called `test`. */
const TEST_FILE = /(?:^|[/._])(?:test|spec)\.tsx?$/;

/**
 * The root-relative paths selected by the Bun invocations in the CI recipe graph. Recognize the command forms used
 * by that graph: direct `bun test`, `test:plain`/`test:dom` in the UI shell recipe, and the two web-bundle recipes.
 * Do not interpret arbitrary shell or treat every file beneath a package as a test.
 */
function ciTestPaths(justfile: Justfile, scripts: Record<string, string>): string[] {
  const paths = new Set<string>();
  const direct = (cwd: string, command: string) => {
    const match = /^bun test(?: --preload \.\/test\/dom\.ts)? ([\w./ -]+)$/.exec(command);
    if (match?.[1] === undefined) return;
    const selectors = match[1].trim().split(/\s+/);
    if (selectors.some((selector) => !/^(?:\.\/)?[\w][\w./-]*$/.test(selector) && selector !== "./.github")) return;
    for (const selector of selectors) paths.add(join(cwd, selector).split(sep).join("/"));
  };
  for (const name of recipeGraph(justfile, [...justfile.ciRecipes])) {
    const recipe = justfile.recipes.get(name);
    if (recipe === undefined) continue;
    let inUi = false;
    for (const line of recipe.body) {
      if (line === "cd ui") inUi = true;
      if (line === "cd ..") inUi = false;
      if (line.startsWith("cd ui && ")) direct("ui", line.slice("cd ui && ".length));
      direct(inUi ? "ui" : "", line.replace(/^JUST=\{\{ quote\(just_executable\(\)\) \}\} /, ""));
      const script =
        /^bun run (test:(?:plain|dom))(?: --coverage --coverage-reporter=lcov --coverage-dir="\$out\/(?:plain|dom)")?$/.exec(
          line,
        )?.[1];
      if (inUi && script !== undefined) direct("ui", scripts[script] ?? "");
    }
    if (!recipe.dependencies.includes("with-web-bundle")) continue;
    const e2e = /; cd ui && (bun test [\w/.-]+)'\)\s*$/.exec(recipe.header)?.[1];
    if (e2e !== undefined) direct("ui", e2e);
    const windowLoop =
      /; cd ui && failed=0; for file in ([\w/.-]+)\/\*\.test\.ts; do bun test --timeout \d+ \\"\$file\\" \|\| failed=1; done; exit \$failed"\)\s*$/;
    const windowDir = windowLoop.exec(recipe.header)?.[1];
    if (windowDir !== undefined) paths.add(`ui/${windowDir}/*.test.ts`);
  }
  return [...paths];
}

function selected(file: string, paths: string[]): boolean {
  return (
    TEST_FILE.test(file) &&
    paths.some((path) => {
      if (path.endsWith("/*.test.ts")) {
        return (
          file.slice(0, file.lastIndexOf("/")) === path.slice(0, -"/*.test.ts".length) && file.endsWith(".test.ts")
        );
      }
      return file === path || file.startsWith(`${path}/`);
    })
  );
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
  const readIfPresent = (path: string) =>
    statSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path, "utf8") : undefined;
  const justfile = parseJustfile(readIfPresent(resolve(root, "justfile")) ?? "");
  const manifest = JSON.parse(readIfPresent(resolve(root, "ui/package.json")) ?? "{}") as {
    scripts?: Record<string, string>;
  };
  const paths = ciTestPaths(justfile, manifest.scripts ?? {});
  for (const file of citingFiles(root, scan)) {
    const source = readFileSync(join(root, file), "utf8");
    if (isSource(file)) for (const id of mentionedIds(source)) add(mentions, id, file);
    if (basename(file) === "justfile") {
      const cited = justfileCitations(parseJustfile(source));
      for (const id of cited.run) add(citations, id, file);
      for (const [id, why] of cited.notRun) add(notRun, id, `${file} (${why})`);
    } else {
      // The recipes of the blocking CI jobs run on Linux. An advisory runner is not evidence that these tests run there.
      const runs = selected(file, paths);
      const cited = sourceCitations(
        source,
        runs ? ["linux"] : [],
        (path) => readIfPresent(resolve(root, file, "..", path)),
        file.endsWith(".tsx"),
      );
      for (const id of cited.orphaned) add(notRun, id, `${file} (not attached to a test)`);
      for (const id of cited.ignored) add(notRun, id, `${file} (a test that never runs)`);
      for (const id of cited.conditional) add(notRun, id, `${file} (a test not proven to run on a CI platform)`);
      for (const id of cited.run) {
        if (runs) add(citations, id, file);
        else add(notRun, id, `${file} (not selected by CI)`);
      }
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
