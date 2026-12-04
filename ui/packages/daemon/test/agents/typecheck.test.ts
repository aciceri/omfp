// The type-check program of `workspaces.check` run on its own, without the folder filter of its report: what `tsc`
// says about omfp's own sources a widget pulls in through `omfp/kit`.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTypecheck } from "../../src/features/agents/check.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// spec: DMN-1430
test("a widget using omfp/kit's math rendering raises no error in the kit's sources, its stylesheet imports included", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-typecheck-")));
  dirs.push(dir);
  const widget = join(dir, "index.tsx");
  writeFileSync(
    widget,
    `import { MathFormula } from "omfp/kit";

export default function Formula() {
  return <MathFormula source="a^2 + b^2 = c^2" display />;
}
`,
  );
  const run = await runTypecheck([], [widget], dir);
  if (run === undefined) throw new Error("TypeScript is not installed next to the daemon");
  // Unfiltered: every error of the program, omfp's own sources included.
  expect(run.output).not.toContain("TS2307");
  expect(run.output).not.toContain("packages/kit/");
  expect(run.output).not.toContain("index.tsx(");
  expect(run.exit).toBe(0);
});
