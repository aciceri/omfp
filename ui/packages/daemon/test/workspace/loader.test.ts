// The loader of init files, exercised through the real workspace host in its worker: value imports of the host's own
// modules, the user's modules loaded fresh at every reload, packages resolved from the init file's folder, and errors
// that point at the user's files.

import { expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { useWorkspaces } from "./harness.ts";

const workspace = useWorkspaces();

test("an init file imports values from @omfp/daemon/workspace and gets the host's own modules", async () => {
  const ws = workspace();
  ws.write(
    ws.initFile,
    [
      `import { Context, OmfpService } from "@omfp/daemon/workspace";`,
      `export default (ctx: Context) => {`,
      `  ctx.methods.define("same", () => ctx instanceof Context && ctx.omfp instanceof OmfpService);`,
      `  ctx.methods.define("dir", () => import.meta.dir);`,
      `};`,
    ].join("\n"),
  );
  expect(await ws.start()).toEqual({ loaded: [ws.initFile], errors: [] });
  expect(await ws.call("same")).toBe(true);
  expect(await ws.call("dir")).toBe(dirname(ws.initFile));
});

test("only code is rewritten: import-like text in strings, templates, regexes and comments stays as written", async () => {
  const ws = workspace();
  ws.write(join(ws.path, ".omfp", "helper.ts"), `export const value = 1;`);
  ws.write(
    ws.initFile,
    [
      `import { value } from "./helper.ts";`,
      `// import.meta.url and from "./helper.ts" in a comment`,
      `const quote = /["'\`]/;`,
      `export const texts = [`,
      `  "import.meta.url",`,
      `  'say hello from "./helper.ts"',`,
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the init file's own source, holding a template literal
      "  `${import.meta.dir} and import.meta.url ${`nested from './helper.ts'`}`,",
      `  quote.source,`,
      `];`,
      `export default (ctx) => { ctx.methods.define("texts", () => [value, ...texts]); };`,
    ].join("\n"),
  );
  expect(await ws.start()).toEqual({ loaded: [ws.initFile], errors: [] });
  expect(await ws.call("texts")).toEqual([
    1,
    "import.meta.url",
    `say hello from "./helper.ts"`,
    `${dirname(ws.initFile)} and import.meta.url nested from './helper.ts'`,
    `["'\`]`,
  ]);
});

test("a regex after an if condition stays text, and a division after parentheses stays code", async () => {
  const ws = workspace();
  ws.write(
    ws.initFile,
    [
      `const four = 4;`,
      `const both = [(four) / 2, import.meta.dir, 8 / 4];`,
      `if (true) /import.meta.url/.test("importXmetaYurl"); export default (ctx) => { ctx.methods.define("both", () => both); };`,
    ].join("\n"),
  );
  expect(await ws.start()).toEqual({ loaded: [ws.initFile], errors: [] });
  expect(await ws.call("both")).toEqual([2, dirname(ws.initFile), 2]);
});

test("a division after a postfix ++ or -- stays code: later imports and import.meta are still rewritten", async () => {
  const ws = workspace();
  ws.write(join(ws.path, ".omfp", "helper.ts"), `export const value = 5;`);
  ws.write(join(ws.path, ".omfp", "other.ts"), `export const value = 7;`);
  ws.write(
    ws.initFile,
    [
      `let up = 2; let down = 9;`,
      // Read as a regular expression, the rest of each line would be text: its import and import.meta left alone.
      `const half = up++ / 2; const helper = await import("./helper.ts"); const dir = import.meta.dir;`,
      `const third = down-- / 3; const other = await import("./other.ts");`,
      `const before = [++up / 2];`,
      `export default (ctx) => { ctx.methods.define("ratios", () => [half, third, ...before, helper.value, other.value, dir]); };`,
    ].join("\n"),
  );
  expect(await ws.start()).toEqual({ loaded: [ws.initFile], errors: [] });
  expect(await ws.call("ratios")).toEqual([1, 3, 2, 5, 7, dirname(ws.initFile)]);
});

test("a division after an object literal stays code, and a regex after a block stays text", async () => {
  const ws = workspace();
  ws.write(join(ws.path, ".omfp", "helper.ts"), `export const value = 7;`);
  ws.write(
    ws.initFile,
    [
      // Read as a regular expression, the rest of the line would be text: its import left alone.
      `const ratio = { valueOf() { return 4; } } / 2; const helper = await import("./helper.ts");`,
      `const nested = [{ a: { b: 6 } }.a.b / 3, import.meta.dir];`,
      `{ } /import.meta.url/.test("x"); const arrow = () => { return 1; }`,
      `/import.meta.dir/.test("x");`,
      `export default (ctx) => { ctx.methods.define("ratio", () => [ratio, helper.value, ...nested]); };`,
    ].join("\n"),
  );
  expect(await ws.start()).toEqual({ loaded: [ws.initFile], errors: [] });
  expect(await ws.call("ratio")).toEqual([2, 7, 2, dirname(ws.initFile)]);
});

test("imports without a space or with comments before their specifier load from the copied graph", async () => {
  const ws = workspace();
  const omfp = join(ws.path, ".omfp");
  ws.write(join(omfp, "side.ts"), `(globalThis as { sideLoaded?: string }).sideLoaded = "side";`);
  ws.write(join(omfp, "helper.ts"), `export const value = "first";`);
  ws.write(join(omfp, "dyn.ts"), `export const dyn = "dyn";`);
  ws.write(
    ws.initFile,
    [
      `import"./side.ts";`,
      `import { value } from /* helper */ "./helper.ts";`,
      `export default async (ctx) => {`,
      `  const { dyn } = await import(/* lazy */ "./dyn.ts");`,
      `  ctx.methods.define("values", () => [globalThis.sideLoaded, value, dyn]);`,
      `};`,
    ].join("\n"),
  );
  expect(await ws.start()).toEqual({ loaded: [ws.initFile], errors: [] });
  expect(await ws.call("values")).toEqual(["side", "first", "dyn"]);

  ws.write(join(omfp, "helper.ts"), `export const value = "second";`);
  expect(await ws.reload()).toEqual({ loaded: [ws.initFile], errors: [] });
  expect(await ws.call("values")).toEqual(["side", "second", "dyn"]);
});

test("a reload imports the init file's own modules fresh, through every level", async () => {
  const ws = workspace();
  const deep = join(ws.path, ".omfp", "lib", "deep.ts");
  ws.write(deep, `export const value = "first";`);
  ws.write(join(ws.path, ".omfp", "helper.ts"), `export { value } from "./lib/deep";`);
  ws.write(
    ws.initFile,
    `import { value } from "./helper.ts";\nexport default (ctx) => { ctx.methods.define("value", () => value); };`,
  );
  await ws.start();
  expect(await ws.call("value")).toBe("first");

  ws.write(deep, `export const value = "second";`);
  expect(await ws.call("value")).toBe("first");
  expect(await ws.reload()).toEqual({ loaded: [ws.initFile], errors: [] });
  expect(await ws.call("value")).toBe("second");
});

test("a package resolves from the init file's folder", async () => {
  const ws = workspace();
  const pkg = join(ws.path, "node_modules", "shout");
  ws.write(join(pkg, "package.json"), JSON.stringify({ name: "shout", type: "module", main: "index.js" }));
  ws.write(join(pkg, "index.js"), `export default (text) => text.toUpperCase() + "!";`);
  ws.write(
    ws.initFile,
    `import shout from "shout";\nexport default (ctx) => { ctx.methods.define("shout", (text) => shout(text)); };`,
  );
  expect(await ws.start()).toEqual({ loaded: [ws.initFile], errors: [] });
  expect(await ws.call("shout", "hi")).toBe("HI!");
});

test("load errors name the user's file and line", async () => {
  const ws = workspace();
  ws.write(ws.initFile, `// a missing module\nimport { nope } from "./missing.ts";\nexport default () => nope;`);
  const missing = await ws.start();
  expect(missing.errors).toHaveLength(1);
  expect(missing.errors[0]?.message).toContain(`${ws.initFile}:2:`);
  expect(missing.errors[0]?.message).toContain("./missing.ts");

  ws.write(
    ws.initFile,
    `export default (ctx) => {\n  ctx.methods.define("a", () => 1);\n  throw new Error("boom");\n};`,
  );
  const thrown = await ws.reload();
  expect(thrown.errors).toHaveLength(1);
  expect(thrown.errors[0]?.message).toContain("boom");
  expect(thrown.errors[0]?.message).toContain(`${ws.initFile}:3:`);
  expect(thrown.errors[0]?.message).not.toContain(join(ws.root, "cache"));
});
