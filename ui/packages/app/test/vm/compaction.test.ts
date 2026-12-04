import { describe, expect, test } from "bun:test";
import { tokensBefore } from "../../src/vm/compaction.ts";

describe("compaction result", () => {
  // spec: UI-1245
  test("the size before is pi's positive tokensBefore", () => {
    expect([tokensBefore({ tokensBefore: 1200 }), tokensBefore({ tokensBefore: 0 }), tokensBefore(null)]).toEqual([
      1200,
      undefined,
      undefined,
    ]);
  });
});
