/** DMN-1763. Import the shipping sources in an isolated tree with neither Pi package installed. */
import { expect, test } from "bun:test";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function independent() {
  const ui = mkdtempSync(join(tmpdir(), "omfp-native-install-"));
  const installed = resolve(import.meta.dir, "../..");
  const daemon = join(ui, "packages", "daemon");
  const modules = join(daemon, "node_modules");
  mkdirSync(modules, { recursive: true });
  symlinkSync(resolve(installed, "../app"), join(ui, "packages", "app"));
  copyFileSync(resolve(installed, "../../package.json"), join(ui, "package.json"));
  copyFileSync(join(installed, "package.json"), join(daemon, "package.json"));
  cpSync(join(installed, "src"), join(daemon, "src"), { recursive: true });
  for (const name of readdirSync(join(installed, "node_modules"))) {
    if (!name.startsWith(".") && name !== "@earendil-works")
      symlinkSync(join(installed, "node_modules", name), join(modules, name));
  }
  return {
    daemon,
    async load(): Promise<typeof import("../../src/index.ts")> {
      return import(pathToFileURL(join(daemon, "src", "index.ts")).href);
    },
    [Symbol.dispose]() {
      rmSync(ui, { recursive: true, force: true });
    },
  };
}

// spec: DMN-1763
test("loading the daemon and workspace declarations does not require either Pi SDK", async () => {
  using install = independent();
  expect(() => Bun.resolveSync("@earendil-works/pi-coding-agent", install.daemon)).toThrow();
  expect(() => Bun.resolveSync("@earendil-works/pi-ai", install.daemon)).toThrow();
  expect(typeof (await install.load()).startDaemon).toBe("function");
});
