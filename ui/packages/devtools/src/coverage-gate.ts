/**
 * Line coverage floors per folder (TST-005: coverage is a floor, never a goal), the TypeScript side of the `cov` gates:
 * reads the LCOV file `bun test --coverage --coverage-reporter=lcov --coverage-dir=<dir>` writes and fails when the
 * lines covered under a folder fall below its minimum, or when no covered file lies under it (a gate measuring nothing
 * is no gate).
 *
 * CLI: `bun packages/devtools/src/coverage-gate.ts <lcov.info> <folder>=<min%>…`, folders relative to the directory
 * `bun test` ran in (the LCOV's `SF:` paths are), e.g. `packages/daemon/src=75 packages/core/src=90`. Prints one
 * line per folder, ` FAIL` at the end of each failing one, and exits 1 on any failure.
 */

/** The lines of one source file: found (`LF`) and hit (`LH`). */
export interface FileCoverage {
  path: string;
  found: number;
  hit: number;
}

/** The files of an LCOV report; `LF`/`LH` when present, else counted from the `DA` records. */
export function parseLcov(lcov: string): FileCoverage[] {
  const files: FileCoverage[] = [];
  let file: FileCoverage | undefined;
  /** The `LF`/`LH` totals of `file`, which win over its counted `DA` records. */
  let totals: { found?: number; hit?: number } = {};
  for (const line of lcov.split(/\r?\n/)) {
    if (line.startsWith("SF:")) {
      file = { path: line.slice(3), found: 0, hit: 0 };
      totals = {};
      continue;
    }
    if (file === undefined) continue;
    if (line.startsWith("DA:")) {
      file.found++;
      if (Number(line.split(",")[1]) > 0) file.hit++;
    } else if (line.startsWith("LF:")) totals.found = Number(line.slice(3));
    else if (line.startsWith("LH:")) totals.hit = Number(line.slice(3));
    else if (line === "end_of_record") {
      files.push({ path: file.path, found: totals.found ?? file.found, hit: totals.hit ?? file.hit });
      file = undefined;
    }
  }
  return files;
}

/** One folder's floor and what the report measured under it. */
export interface GateResult {
  folder: string;
  min: number;
  /** Share of the lines under `folder` that ran, in percent; `undefined` when no file lies under it. */
  percent: number | undefined;
  passed: boolean;
}

/** Checks each `folder → min%` floor against `files`; a file counts for a folder its path lies under. */
export function gate(files: FileCoverage[], floors: [string, number][]): GateResult[] {
  return floors.map(([folder, min]) => {
    const prefix = `${folder.replace(/\/+$/, "")}/`;
    const under = files.filter((file) => file.path.startsWith(prefix));
    const found = under.reduce((sum, file) => sum + file.found, 0);
    const hit = under.reduce((sum, file) => sum + file.hit, 0);
    const percent = found === 0 ? undefined : (hit * 100) / found;
    return { folder, min, percent, passed: percent !== undefined && percent >= min };
  });
}

/** `folder: 81.23% of lines (min 75%)`, truncated to two decimals, with ` FAIL` when it failed. */
export function describe(result: GateResult): string {
  const measured =
    result.percent === undefined ? "no file covered" : `${Math.floor(result.percent * 100) / 100}% of lines`;
  return `${result.folder}: ${measured} (min ${result.min}%)${result.passed ? "" : " FAIL"}`;
}

/** `folder=min` arguments as floors; throws on a malformed one. */
export function parseFloors(args: string[]): [string, number][] {
  return args.map((arg) => {
    const match = /^(.+)=(\d+(?:\.\d+)?)$/.exec(arg);
    if (match === null) throw new Error(`expected <folder>=<min%>, got ${arg}`);
    return [match[1] ?? "", Number(match[2])];
  });
}

if (import.meta.main) {
  const [lcovPath, ...floorArgs] = process.argv.slice(2);
  if (lcovPath === undefined || floorArgs.length === 0) {
    console.error("usage: coverage-gate.ts <lcov.info> <folder>=<min%>…");
    process.exit(2);
  }
  const results = gate(parseLcov(await Bun.file(lcovPath).text()), parseFloors(floorArgs));
  for (const result of results) console.log(describe(result));
  process.exitCode = results.every((result) => result.passed) ? 0 : 1;
}
