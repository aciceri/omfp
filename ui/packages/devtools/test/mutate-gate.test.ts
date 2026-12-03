/** The mutation gate's shards: which modules each CI job mutates. */

import { expect, test } from "bun:test";
import { shard, TARGETS, type Target } from "../src/mutate-gate.ts";

const target = (file: string, seconds: number): Target => ({ file, tests: [], min: 0, seconds });
const files = (targets: Target[]) => targets.map((each) => each.file);

// spec: TST-121
test("the shards of the gate are disjoint and together mutate every module, in the gate's order", () => {
  for (const count of [1, 2, 3, 4, TARGETS.length + 1]) {
    const shares = Array.from({ length: count }, (_, index) => shard(TARGETS, index + 1, count));
    expect(shares.flatMap(files).sort()).toEqual(files(TARGETS).sort());
    for (const share of shares) {
      expect(files(share)).toEqual(files(TARGETS).filter((file) => files(share).includes(file)));
    }
  }
});

// spec: TST-121
test("the slowest module gets a shard of its own when the others fill the rest", () => {
  const targets = [target("a", 10), target("b", 40), target("c", 20), target("d", 15), target("e", 5)];
  expect([1, 2, 3].map((index) => files(shard(targets, index, 3)))).toEqual([["b"], ["c", "e"], ["a", "d"]]);
});
