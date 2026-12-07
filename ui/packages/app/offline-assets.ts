/** Build-time static entry/import-map dependency closure for the browser's shell precache (UI-1601). */

const BUILD_ORIGIN = "https://build.invalid";

export async function eagerScripts(
  roots: readonly string[],
  scripts: ReadonlySet<string>,
  read: (path: string) => Promise<string>,
): Promise<ReadonlySet<string>> {
  const transpiler = new Bun.Transpiler({ loader: "js" });
  const visited = new Set<string>();
  const todo = [...roots];
  for (const script of todo) {
    if (!scripts.has(script) || visited.has(script)) continue;
    visited.add(script);
    const base = new URL(script, BUILD_ORIGIN);
    for (const edge of transpiler.scanImports(await read(script))) {
      if (edge.kind !== "import-statement" || !/^[./]/.test(edge.path)) continue;
      const target = new URL(edge.path, base);
      if (target.origin === BUILD_ORIGIN) todo.push(target.pathname);
    }
  }
  return visited;
}
