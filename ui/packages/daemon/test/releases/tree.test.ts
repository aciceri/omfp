// What makes two trees the same program.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logicDigest, treeDigest } from "../../src/releases/tree.ts";
import { type Installation, installation } from "./support.ts";

let at: Installation | undefined;
afterEach(() => {
  if (at !== undefined) rmSync(at.dir, { recursive: true, force: true });
});

// spec: DMN-1852
test("windows, tests and the interpreter a packager names leave the daemon's code the same; its own files do not", async () => {
  at = installation("#!/usr/bin/env bun\nserve();\n");
  const { ui } = at;
  const write = (file: string, text: string) => writeFileSync(join(ui, "packages", file), text);
  const [logic, tree] = [await logicDigest(ui), await treeDigest(ui)];

  write("daemon/src/main.ts", "#!/nix/store/bun\nserve();\n");
  mkdirSync(join(ui, "packages/daemon/test"));
  write("daemon/test/some.test.ts", "test");
  expect([await logicDigest(ui), await treeDigest(ui)]).toEqual([logic, tree]);

  write("app/window.tsx", "window");
  expect(await logicDigest(ui)).toBe(logic);
  expect(await treeDigest(ui)).not.toBe(tree);

  write("daemon/src/main.ts", "serve(1);\n");
  expect(await logicDigest(ui)).not.toBe(logic);
});
