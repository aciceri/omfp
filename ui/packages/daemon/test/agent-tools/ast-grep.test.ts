// `ast_grep` and `ast_edit` in a real thread host on a scripted model, over the `ast-grep` on PATH: omp's result
// shapes, read by the app's search and edit cards, and the rewrite applied to the files. The dev shell has `ast-grep` on
// every platform, so the test runs everywhere and fails without it rather than skip.

import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { toolCard } from "../../../app/src/vm/tool.ts";
import { runAstGrep } from "../../src/pi/features/ast-grep.ts";
import { thread, useSandbox } from "./support.ts";

const sandbox = useSandbox();
const A = ["const x = 1;", "console.log(x);", "console.log(", "  x + 1,", ");", ""].join("\n");

// spec: DMN-1825
test("ast-grep gets the environment as it is when the command starts", async () => {
  const { cwd } = sandbox.init();
  const binary = join(cwd, "ast-grep");
  writeFileSync(binary, '#!/bin/sh\nprintf \'{"file":"fixture.ts","text":"%s"}\\n\' "$OMFP_TEST_AST_ENV"\n', {
    mode: 0o755,
  });
  const previous = process.env.OMFP_TEST_AST_ENV;
  process.env.OMFP_TEST_AST_ENV = "current-value";
  try {
    expect(await runAstGrep(binary, cwd, [])).toMatchObject([{ file: "fixture.ts", text: "current-value" }]);
  } finally {
    if (previous === undefined) delete process.env.OMFP_TEST_AST_ENV;
    else process.env.OMFP_TEST_AST_ENV = previous;
  }
});

// spec: AGT-406
// spec: AGT-407
// spec: AGT-408
test("ast_grep finds structural matches and ast_edit rewrites them in the files", async () => {
  const init = sandbox.init();
  mkdirSync(join(init.cwd, "src"));
  writeFileSync(join(init.cwd, "src", "a.ts"), A);
  writeFileSync(join(init.cwd, "src", "b.ts"), 'console.log("b");\n');
  writeFileSync(join(init.cwd, "src", "c.py"), 'print("c")\n');
  const host = await thread(init);
  const state = await host.prompt("ast");
  expect(state.transcript.at(-1)?.message).toMatchObject({ role: "assistant", content: [{ text: "rewritten" }] });

  const card = (name: string) => {
    const run = state.tools.find((candidate) => candidate.tool_name === name);
    expect(run?.status).toBe("succeeded");
    return toolCard(run?.tool_call_id ?? "", undefined, run, undefined, undefined).view;
  };
  expect(card("ast_grep")).toEqual({
    kind: "search",
    query: "console.log($A)",
    scope: "src",
    files: [
      {
        path: "src/a.ts",
        count: 2,
        matches: [
          { line: 2, code: "console.log(x)", captures: "A=x" },
          { line: 3, code: "console.log(\n  x + 1,\n)", captures: "A=x + 1" },
        ],
      },
      { path: "src/b.ts", count: 1, matches: [{ line: 1, code: 'console.log("b")', captures: 'A="b"' }] },
    ],
    total: "3 matches in 2 files",
    truncated: false,
  });
  expect(card("ast_edit")).toEqual({
    kind: "ast_edit",
    pattern: "console.log($A)",
    files: [
      {
        path: "src/a.ts",
        count: 2,
        diff: [
          { kind: "del", text: "console.log(x)", oldLine: 2 },
          { kind: "add", text: "logger.info(x)", newLine: 2 },
          { kind: "del", text: "console.log(", oldLine: 3 },
          { kind: "add", text: "logger.info(x + 1)", newLine: 3 },
        ],
      },
      {
        path: "src/b.ts",
        count: 1,
        diff: [
          { kind: "del", text: 'console.log("b")', oldLine: 1 },
          { kind: "add", text: 'logger.info("b")', newLine: 1 },
        ],
      },
    ],
    total: "3 replacements in 2 files",
    applied: true,
    truncated: false,
  });
  expect(readFileSync(join(init.cwd, "src", "a.ts"), "utf8")).toBe(
    ["const x = 1;", "logger.info(x);", "logger.info(x + 1);", ""].join("\n"),
  );
  expect(readFileSync(join(init.cwd, "src", "b.ts"), "utf8")).toBe('logger.info("b");\n');
  expect(readFileSync(join(init.cwd, "src", "c.py"), "utf8")).toBe('print("c")\n');
}, 20_000);
