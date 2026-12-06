/** The TypeScript `spec-trace`: definitions, citations, the justfile's recipes and the cross-check. */

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type Citations,
  citedIds,
  citingFiles,
  definedIds,
  duplicateDefinitions,
  isSource,
  justfileCitations,
  mentionedIds,
  parseJustfile,
  retiredIds,
  run,
  runByCi,
  sourceCitations,
  trace,
} from "../src/spec-trace.ts";

/** `text` with `@` standing for the citation marker, so this file does not itself cite the IDs in it. */
const marked = (text: string) => text.replaceAll("@", "spec:");
const testSource = (text: string) => `import { describe, it, test } from "bun:test";\n${marked(text)}`;

function cited(pairs: [string, string][]): Citations {
  const citations: Citations = new Map();
  for (const [id, file] of pairs) citations.set(id, new Set([...(citations.get(id) ?? []), file]));
  return citations;
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A temporary repository holding `files` (path → content). */
function repository(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "omfp-spec-trace-"));
  roots.push(root);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

// spec: TST-040
test("defined IDs come from the first cell of table rows only", () => {
  const markdown = [
    "| ID | Requirement |",
    "| --- | --- |",
    "| DMN-012 | Transcripts are not stored; see DMN-013. |",
    "| E2E-04 | Reload mid-stream. |",
    "| UI-1000 | A row past 999. |",
    "| D-01 | A decision. |",
    "| S-10 | A spike. |",
    "| M9 | A milestone. |",
    "Text mentioning ARC-001 is not a definition.",
  ].join("\n");

  expect(definedIds(markdown)).toEqual(["DMN-012", "E2E-04", "UI-1000"]);
});

// spec: TST-122
test("an ID defined by more than one row is a duplicate, named with each place", () => {
  const rows = (...ids: string[]) => ["| ID | Requirement |", "| --- | --- |", ...ids.map((id) => `| ${id} | x |`)];
  const files: [string, string][] = [
    ["02-daemon.md", rows("DMN-001", "DMN-002", "DMN-001").join("\n")],
    ["04-ui.md", rows("UI-001", "DMN-002").join("\n")],
  ];

  expect(duplicateDefinitions(files)).toEqual([
    "DMN-001 is defined more than once: 02-daemon.md:3, 02-daemon.md:5",
    "DMN-002 is defined more than once: 02-daemon.md:4, 04-ui.md:4",
  ]);
});

// spec: TST-040
test("cited IDs accept single and comma-separated citations", () => {
  const source = marked('// @ TST-020\ntest();\n// @ ENV-010, ENV-011\n# @ ARC-010\nconst s = "spec";');

  expect(citedIds(source)).toEqual(["TST-020", "ENV-010", "ENV-011", "ARC-010"]);
});

// spec: TST-040
test("a citation counts only in a comment, never inside a string or template literal", () => {
  const source = testSource(
    [
      "const a = '// @ UI-001';",
      'const b = "@ UI-002";',
      "const c = `",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the source text of a template literal
      "// @ UI-003 ${x /* @ UI-004 */}",
      "`;",
      "const r = /['\"`]/; // @ UI-005",
      "/* @ UI-006 */",
      "test('x', () => {});",
    ].join("\n"),
  );

  expect(sourceCitations(source)).toEqual({
    run: ["UI-006"],
    ignored: [],
    conditional: [],
    orphaned: ["UI-004", "UI-005"],
  });
});

// spec: TST-114
test("citations of skipped and todo tests are apart", () => {
  const source = testSource(
    [
      "  // @ UI-001",
      '  test("runs", () => {});',
      "  // @ UI-002",
      "  // a note",
      '  test.skip("skipped", () => {});',
      "// @ UI-003",
      'it.todo("later");',
    ].join("\n"),
  );

  expect(sourceCitations(source)).toEqual({
    run: ["UI-001"],
    ignored: ["UI-002", "UI-003"],
    conditional: [],
    orphaned: [],
  });
});

// spec: TST-123
test("citations of tests skipped on a condition are apart, unless a platform they always run on is named", () => {
  const source = testSource(
    [
      'const LINUX = process.platform === "linux";',
      "// @ UI-001",
      'test.skipIf(!LINUX)("a", () => {});',
      "// @ UI-002",
      "// spec-platform: linux",
      'it.skipIf(!LINUX)("b", () => {});',
      "const onBus = test.skipIf(!LINUX);",
      "// @ UI-003",
      'onBus("c", () => {});',
      'describe.skipIf(chromium === undefined)("d", () => {',
      "  // @ UI-004",
      '  test("e", () => { expect(f(")")).toBe(g()); });',
      "  // spec-platform: darwin",
      "  // @ UI-005",
      '  test("f", () => {});',
      "});",
      'describe.skip("g", () => {',
      "  // @ UI-006",
      '  test("h", () => {});',
      "});",
      "// @ UI-007",
      'test.if(ready)("i", () => {});',
      "// @ UI-008",
      "// spec-platform: plan9",
      'test.skipIf(!PLAN9)("j", () => {});',
      "// @ UI-009",
      'test("k", () => {});',
      "// @ UI-010",
      "// spec-platform: linux",
      'test.skipIf(true)("never", () => {});',
      "// @ UI-011",
      "// spec-platform: linux",
      'test.skipIf(allLinux || unavailable)("not provable", () => {});',
      "// @ UI-012",
      'test.if(true)("still needs a platform", () => {});',
    ].join("\n"),
  );

  expect(sourceCitations(source)).toEqual({
    run: ["UI-002", "UI-009"],
    ignored: ["UI-006"],
    conditional: ["UI-001", "UI-003", "UI-004", "UI-005", "UI-007", "UI-008", "UI-010", "UI-011", "UI-012"],
    orphaned: [],
  });
});

// spec: TST-114
test("markers on suites, helpers, unreachable registrations, and non-Bun calls do not count", () => {
  const source = testSource(
    [
      "// @ UI-001",
      "function helper() {",
      "  // @ UI-002",
      '  test("not registered", () => {});',
      "}",
      "// @ UI-003",
      'describe("suite", () => {',
      "  // @ UI-004",
      '  test.each([1, 2])("runs", () => {});',
      "  // @ UI-005",
      '  test.each([])("no cases", () => {});',
      "});",
    ].join("\n"),
  );
  expect(sourceCitations(source)).toEqual({
    run: ["UI-004"],
    ignored: ["UI-005"],
    conditional: [],
    orphaned: ["UI-001", "UI-002", "UI-003"],
  });
  const unrelated = marked('const test = () => {};\n// @ UI-006\ntest("not Bun", () => {});');
  expect(sourceCitations(unrelated).orphaned).toEqual(["UI-006"]);
});

// spec: TST-123
test("guard names are not resolved through a shadowing suite scope", () => {
  const source = testSource(
    [
      "const ENABLED = true;",
      "// @ UI-001",
      "// spec-platform: linux",
      'test.if(ENABLED)("top-level guard", () => {});',
      'describe("suite", () => {',
      "  const ENABLED = false;",
      "  // @ UI-002",
      "  // spec-platform: linux",
      '  test.if(ENABLED)("shadowed guard", () => {});',
      "  // @ UI-003",
      "  // spec-platform: linux",
      '  test.if(true)("literal guard", () => {});',
      "});",
    ].join("\n"),
  );
  expect(sourceCitations(source)).toEqual({
    run: ["UI-001", "UI-003"],
    ignored: [],
    conditional: ["UI-002"],
    orphaned: [],
  });
});

// spec: TST-114
test("parameterized registrations need provably nonempty rows", () => {
  const source = testSource(
    [
      "const cases = [];",
      "// @ UI-001",
      'test.each(cases)("no cases", () => {});',
      "// @ UI-002",
      'test.each([...cases])("no explicit row", () => {});',
      "// @ UI-003",
      'test.each([[1]] as const)("known row", () => {});',
      "const table = describe.each(cases);",
      'table("no suites", () => {',
      "  // @ UI-004",
      '  test("not registered", () => {});',
      "});",
      "// @ UI-005",
      'test.each([1].filter(() => false))("not an inline array", () => {});',
      "// @ UI-006",
      'test.each([...cases, 1],)("still has a known row", () => {});',
    ].join("\n"),
  );
  expect(sourceCitations(source)).toEqual({
    run: ["UI-003", "UI-006"],
    ignored: ["UI-001", "UI-002", "UI-004", "UI-005"],
    conditional: [],
    orphaned: [],
  });
});

// spec: TST-114, TST-123
test("ordinary function suites register tests and inherit enclosing skips", () => {
  const source = testSource(
    [
      'describe("suite", function () {',
      "  // @ UI-001",
      '  test("registered", () => {});',
      '  describe.skip("skipped suite", function named() {',
      '    describe("inner suite", () => {',
      "      // @ UI-002",
      '      test("skipped", () => {});',
      "    });",
      "  });",
      "});",
      'describe("not the suite body", wrap(function () {',
      "  // @ UI-003",
      '  test("not proven to register", () => {});',
      "}));",
      'describe("uses a different callback", function () {',
      "  // @ UI-004",
      '  test("not registered", () => {});',
      "} && (() => {}));",
    ].join("\n"),
  );
  expect(sourceCitations(source)).toEqual({
    run: ["UI-001"],
    ignored: ["UI-002"],
    conditional: [],
    orphaned: ["UI-003", "UI-004"],
  });
});

// spec: TST-114
test("CI selection follows recipes and their Bun scripts, not the scan paths", () => {
  const tests = (id: string) => testSource(`// @ ${id}\ntest("a test", () => {});`);
  const root = repository({
    "docs/specs/04-ui.md": Array.from({ length: 5 }, (_, i) => `| UI-00${i + 1} | X. |`).join("\n"),
    "ui/package.json": JSON.stringify({ scripts: { "test:plain": "bun test selected" } }),
    justfile: [
      'ci_recipes := "test-ts"',
      "test-ts: workflow",
      "    #!/usr/bin/env bash",
      "    cd ui",
      "    bun run test:plain",
      "review-only:",
      "    cd ui && bun test extras",
      "workflow:",
      "    bun test ./.github",
    ].join("\n"),
    "ui/selected/a.test.ts": tests("UI-001"),
    "ui/extras/b.test.ts": tests("UI-002"),
    "ui/selected/helper.ts": tests("UI-003"),
    ".github/workflow.test.ts": tests("UI-004"),
    "ui/selected-extra/c.test.ts": tests("UI-005"),
  });
  const report = run(root, "docs/specs", ["ui", ".github"]);
  expect([...report.citations.keys()].sort()).toEqual(["UI-001", "UI-004"]);
  expect([...report.notRun.keys()].sort()).toEqual(["UI-002", "UI-003", "UI-005"]);
  expect(report.errors).toHaveLength(3);
});

// spec: TST-114, TST-123
test("desktop test selection and platform proof use the actual loop, filename and imported guard", () => {
  const linuxTest = testSource(
    [
      'import { ON_LINUX as LINUX } from "./harness.ts";',
      'const onlyLinux = it.if(LINUX && (process.platform !== "darwin" || unknownFlag));',
      "// @ UI-001",
      "// spec-platform: linux",
      'onlyLinux("checks a Linux-only behavior", () => {});',
      "// @ UI-002",
      "// spec-platform: darwin",
      'test.skipIf(process.platform === "linux")("not selected on Darwin", () => {});',
    ].join("\n"),
  );
  const root = repository({
    "docs/specs/04-ui.md": "| UI-001 | X. |\n| UI-002 | Y. |\n| UI-003 | Z. |",
    justfile: [
      'ci_recipes := "test-desktop"',
      String.raw`test-desktop: (with-web-bundle "echo setup; cd ui && failed=0; for file in windows/*.test.ts; do bun test --timeout 1000 \"$file\" || failed=1; done; exit $failed")`,
      "with-web-bundle command:",
      "    {{ command }}",
    ].join("\n"),
    "ui/windows/a.test.ts": linuxTest,
    "ui/windows/harness.ts": 'export const ON_LINUX = process.platform === "linux";',
    "ui/windows/sub/a.test.ts": testSource('// @ UI-003\ntest("not part of the window loop", () => {});'),
  });
  const report = run(root, "docs/specs", ["ui"]);
  expect([...report.citations.keys()]).toEqual(["UI-001"]);
  expect([...report.notRun.keys()]).toEqual(["UI-002", "UI-003"]);
});

// spec: TST-114
test("JSX closing tags do not break attribution of later component tests", () => {
  const source = testSource(
    [
      'describe("components", () => {',
      '  test("uncited", () => { render(<><span>{thing}</span></>); });',
      "  // @ UI-001",
      '  test("cited", () => {});',
      "});",
    ].join("\n"),
  );
  expect(sourceCitations(source, ["linux"], undefined, true).run).toEqual(["UI-001"]);
});

// spec: TST-114
test("justfile citations count only in recipes `just ci` runs", () => {
  const justfile = parseJustfile(
    marked(
      [
        "# Development tasks.",
        "",
        'ci_recipes := "check test-e2e"',
        "",
        '# @ TST-001 — the checks\ncheck: lint (spec-trace "x y")',
        "",
        "# Formatting\n# @ TST-002\nlint:\n    cargo fmt --check  # @ TST-003",
        "",
        "spec-trace:\n    bun spec-trace.ts",
        "",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion in a recipe
        "# @ TST-004\ntest-e2e: (with-web-bundle 'run ${A:-$(b)}; c')",
        "",
        "# @ TST-005\n[private]\nwith-web-bundle command:\n    {{ command }}",
        "",
        '# @ ENV-062 — release only\npackage-linux out="dist": build-web\n    sh {{ out }}',
        "",
        'build-web out="":\n    bun run build',
        "",
        'ci: (with-web-bundle just + " " + ci_recipes)',
        "",
        '# @ TST-006, a note about nothing\n\nexport X := "1"',
        "",
      ].join("\n"),
    ),
  );

  expect(justfile.recipes.get("check")?.dependencies).toEqual(["lint", "spec-trace"]);
  expect([...runByCi(justfile)].sort()).toEqual(["check", "ci", "lint", "spec-trace", "test-e2e", "with-web-bundle"]);
  expect(justfileCitations(justfile)).toEqual({
    run: ["TST-001", "TST-002", "TST-003", "TST-004", "TST-005"],
    notRun: [
      ["ENV-062", "recipe package-linux, not run by `just ci`"],
      ["TST-006", "no recipe"],
    ],
  });
});

// spec: TST-040
test("citing an undefined requirement is an error", () => {
  const report = trace(new Set(), cited([["DMN-999", "a.ts"]]), cited([["DMN-998", "b.ts (a test that never runs)"]]));

  expect(report.errors).toEqual([
    "DMN-998 is cited in b.ts (a test that never runs) but defined in no spec",
    "DMN-999 is cited in a.ts but defined in no spec",
  ]);
});

// spec: TST-040
test("every defined requirement needs a citation", () => {
  const report = trace(new Set(["ENV-010", "TST-020"]), cited([["ENV-010", "versions.ts"]]), new Map());

  expect(report.errors).toEqual(["TST-020 has no test"]);
});

// spec: TST-114
test("a requirement cited only where nothing runs has no test", () => {
  const notRun = cited([["TST-100", "e2e/perf.test.ts (a test that never runs)"]]);

  const report = trace(new Set(["TST-100"]), new Map(), notRun);

  expect(report.errors).toEqual([
    "TST-100 has no test (cited only where nothing runs: e2e/perf.test.ts (a test that never runs))",
  ]);
  expect(report.notRun).toEqual(notRun);
});

// spec: TST-040
test("retired IDs are listed with their ranges and may be neither defined nor cited", () => {
  const readme = [
    "- A requirement whose behavior goes is deleted. Retired IDs: ARC-002, AGT-008..AGT-010 and",
    "  DMN-024 (gone with D-05/D-11), E2E-07.",
    "- One observable behavior per row (UI-001).",
  ].join("\n");

  const retired = retiredIds(readme);

  expect(retired).toEqual(["ARC-002", "AGT-008", "AGT-009", "AGT-010", "DMN-024", "E2E-07"]);
  expect(trace(new Set(["ARC-002"]), cited([["AGT-009", "a.ts"]]), new Map(), new Set(retired)).errors).toEqual([
    "AGT-009 is retired but cited in a.ts",
    "ARC-002 is retired but defined in a spec",
  ]);
});

// spec: TST-130
test("sources name requirements anywhere: comments, descriptions and other strings", () => {
  const source = [
    "/** The threads (DMN-073, PRT-430..PRT-432). */",
    'const describe = { "threads.list": "Thread summaries (PRT-090)." };',
    "const notAnId = 'XDMN-0731 UI-12 UI-1205-a D-40 E2E-07';",
  ].join("\n");

  expect(mentionedIds(source)).toEqual(["DMN-073", "PRT-430", "PRT-432", "PRT-090", "E2E-07"]);
  expect(
    ["ui/packages/daemon/src/a.ts", "src/b.tsx", "ui/packages/app/test/c.ts", "ui/packages/x/src/d.test.ts"].map(
      isSource,
    ),
  ).toEqual([true, true, false, false]);
});

// spec: TST-130
test("a source naming an undefined or retired requirement is an error", () => {
  const mentions = cited([
    ["PRT-090", "src/a.ts"],
    ["PRT-091", "src/b.ts"],
    ["UI-001", "src/a.ts"],
  ]);

  const report = trace(
    new Set(["UI-001"]),
    cited([["UI-001", "a.test.ts"]]),
    new Map(),
    new Set(["PRT-091"]),
    mentions,
  );

  expect(report.errors).toEqual([
    "PRT-090 is named in src/a.ts but defined in no spec",
    "PRT-091 is retired but named in src/b.ts",
  ]);
});

// spec: TST-040
test("citations are read from TypeScript and the justfile outside dependency, build and hidden directories", () => {
  const root = repository(
    Object.fromEntries(
      [
        "justfile",
        "crates/a/src/lib.rs",
        "ui/packages/core/src/reducer.ts",
        "ui/packages/core/test/reducer.test.ts",
        "ui/packages/app/test/widgets/threads.test.tsx",
        "ui/packages/app/dist/app.ts",
        "ui/node_modules/typescript/lib/lib.d.ts",
        "ui/packages/core/node_modules/dep/index.ts",
        "ui/.cache/x.ts",
        ".github/check-workflow.test.ts",
        "ui/package.json",
      ].map((file) => [file, ""]),
    ),
  );

  expect(citingFiles(root, ["ui", ".github", "justfile", "missing"])).toEqual([
    ".github/check-workflow.test.ts",
    "justfile",
    "ui/packages/app/test/widgets/threads.test.tsx",
    "ui/packages/core/src/reducer.ts",
    "ui/packages/core/test/reducer.test.ts",
  ]);
});

// spec: TST-122
test("a repository whose specs define an ID twice fails", () => {
  const root = repository({
    "docs/specs/04-ui.md": "| UI-001 | A. |\n| UI-001 | B. |\n",
    "ui/a.test.ts": testSource('// @ UI-001\ntest("a", () => {});\n'),
    justfile: 'ci_recipes := "check"\ncheck:\n    cd ui && bun test ./a.test.ts\n',
  });

  expect(run(root, "docs/specs", ["ui"]).errors).toEqual(["UI-001 is defined more than once: 04-ui.md:1, 04-ui.md:2"]);
});

// spec: TST-040, TST-114, TST-123, TST-130
test("a repository is traced against the specs of one folder", () => {
  const root = repository({
    "docs/next/README.md": "- Retired IDs: UI-009.\n",
    "docs/next/04-ui.md": "| ID | Requirement |\n| --- | --- |\n| UI-001 | A. |\n| UI-002 | B. |\n| UI-005 | C. |\n",
    "docs/old/04-ui.md": "| UI-003 | Old. |\n",
    "ui/a.test.ts": testSource('// @ UI-001\ntest("a", () => {});\n// @ UI-002\ntest.skip("b", () => {});\n'),
    "ui/b.test.ts": testSource('// @ UI-003\ntest("c", () => {});\n// @ UI-005\ntest.skipIf(x)("d", () => {});\n'),
    "ui/src/c.ts": "/** Names UI-001 and UI-004. */\n",
    justfile: marked('ci_recipes := "x"\n\n# @ UI-009\nx:\n    cd ui && bun test ./a.test.ts ./b.test.ts\n'),
  });

  const report = run(root, "docs/next", ["ui", "justfile"]);

  expect(report.citations).toEqual(
    cited([
      ["UI-001", "ui/a.test.ts"],
      ["UI-003", "ui/b.test.ts"],
      ["UI-009", "justfile"],
    ]),
  );
  expect(report.errors).toEqual([
    "UI-004 is named in ui/src/c.ts but defined in no spec",
    "UI-003 is cited in ui/b.test.ts but defined in no spec",
    "UI-009 is retired but cited in justfile",
    "UI-002 has no test (cited only where nothing runs: ui/a.test.ts (a test that never runs))",
    "UI-005 has no test (cited only where nothing runs: ui/b.test.ts (a test not proven to run on a CI platform))",
  ]);
});
