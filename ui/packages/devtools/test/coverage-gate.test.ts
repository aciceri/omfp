/** The coverage gate: LCOV totals per folder against their floors. */

import { expect, test } from "bun:test";
import { describe, gate, parseFloors, parseLcov } from "../src/coverage-gate.ts";

const LCOV = [
  "TN:",
  "SF:packages/daemon/src/rpc.ts",
  "DA:1,1",
  "DA:2,0",
  "LF:4",
  "LH:3",
  "end_of_record",
  "SF:packages/daemon/src/kernel/store.ts",
  "DA:1,5",
  "DA:2,0",
  "end_of_record",
  "SF:packages/daemon-extra/src/x.ts",
  "LF:10",
  "LH:0",
  "end_of_record",
].join("\n");

test("LCOV files take their LF/LH totals, or count their DA records without them", () => {
  expect(parseLcov(LCOV)).toEqual([
    { path: "packages/daemon/src/rpc.ts", found: 4, hit: 3 },
    { path: "packages/daemon/src/kernel/store.ts", found: 2, hit: 1 },
    { path: "packages/daemon-extra/src/x.ts", found: 10, hit: 0 },
  ]);
});

test("a folder passes at or above its floor, counting only the files under it", () => {
  const results = gate(parseLcov(LCOV), parseFloors(["packages/daemon/src=66", "packages/daemon/src/kernel/=51"]));

  expect(results.map(describe)).toEqual([
    "packages/daemon/src: 66.66% of lines (min 66%)",
    "packages/daemon/src/kernel/: 50% of lines (min 51%) FAIL",
  ]);
  expect(results.map((result) => result.passed)).toEqual([true, false]);
});

test("a folder no covered file lies under fails", () => {
  const [result] = gate(parseLcov(LCOV), [["packages/core/src", 90]]);

  expect(result && describe(result)).toBe("packages/core/src: no file covered (min 90%) FAIL");
});

test("a floor that is not <folder>=<min%> is refused", () => {
  expect(() => parseFloors(["packages/core/src"])).toThrow("expected <folder>=<min%>, got packages/core/src");
  expect(parseFloors(["a=90", "b/c=75.5"])).toEqual([
    ["a", 90],
    ["b/c", 75.5],
  ]);
});
