/** L0: the flavor's widgets are written like agent widgets, so `widgets.copy` can copy their folders into a workspace. */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SHELL_WIDGETS, shellWidgetEntry } from "../../src/layout.ts";
import { WIDGETS, widgetEntry } from "../../src/widgets.ts";

const FOLDERS = join(import.meta.dir, "../../src/widgets");
/** What an agent widget may import (AGT-012), besides files of its own folder. */
const ALLOWED = new Set(["react", "react/jsx-runtime", "react-dom", "omfp/sdk", "omfp/kit"]);

/** Every value import of `folder`'s TypeScript files (type-only imports are stripped like the daemon's oxc does). */
function valueImports(folder: string): { file: string; path: string }[] {
  // The production JSX runtime, as the daemon compiles widgets (DMN-084).
  const transpiler = new Bun.Transpiler({
    loader: "tsx",
    tsconfig: { compilerOptions: { jsx: "react-jsx", jsxImportSource: "react" } },
  });
  return readdirSync(join(FOLDERS, folder))
    .filter((file) => /\.(ts|tsx)$/.test(file))
    .flatMap((file) =>
      transpiler
        .scanImports(readFileSync(join(FOLDERS, folder, file), "utf8"))
        .map((entry) => ({ file: `${folder}/${file}`, path: entry.path })),
    );
}

describe("copyable flavor widgets", () => {
  // spec: AGT-021, AGT-012, UI-1264, UI-083, UI-273, UI-290, UI-749, DMN-1219
  test("every folder is a declared widget; value imports come only from react, omfp/sdk, omfp/kit and the folder", () => {
    const folders = readdirSync(FOLDERS, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const definitions = { ...SHELL_WIDGETS, ...WIDGETS };
    expect(Object.keys(definitions).sort()).toEqual(folders);
    for (const [name, entry] of Object.entries(definitions)) expect(dirname(entry)).toBe(name);
    const forbidden = folders
      .flatMap(valueImports)
      .filter(({ path }) => !ALLOWED.has(path) && !(path.startsWith("./") && !path.includes("..")));
    expect(forbidden).toEqual([]);
  });

  // spec: AGT-021, DMN-1219
  test("each widget's entry file default-exports its component", async () => {
    for (const name of Object.keys(WIDGETS)) {
      // Each by the path the daemon loads it from (`widgetEntry`), as a view's `omfp:<name>` does.
      const module = (await import(widgetEntry(name))) as { default?: unknown };
      expect([name, typeof module.default]).toEqual([name, "function"]);
    }
    for (const name of ["views", "areas", "remotes"] as const) {
      const module = (await import(shellWidgetEntry(name))) as { default?: unknown };
      expect([name, typeof module.default]).toEqual([name, "function"]);
    }
    expect(() => widgetEntry("nope")).toThrow("@omfp/flavor has no widget nope");
  });
});
