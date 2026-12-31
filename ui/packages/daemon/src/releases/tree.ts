/**
 * What an omfp installation is made of (D-41): a `ui` folder with its packages and installed dependencies, and the
 * built web bundle. The digests say whether two trees are the same program, and whether they differ only in what a
 * window loads, so that a daemon can take the new windows without a restart.
 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/** The packages an installation holds (nix/daemon.nix, contrib/release/lib.sh). */
export const PACKAGES = [
  "app",
  "browser",
  "client",
  "core",
  "daemon",
  "desktop",
  "flavor",
  "kit",
  "otel",
  "protocol",
] as const;

/** The packages the running daemon has loaded, and the one file it takes from the app. */
const LOGIC = ["browser", "core", "daemon", "flavor", "otel", "protocol"] as const;
const LOGIC_FILES = ["packages/app/index-html.ts"];

/** Never part of the program: what is installed, built or only tested. */
const SKIPPED = new Set(["node_modules", "dist", "test"]);

/** Whether a file or folder called `name` is left out of the program, wherever it stands. */
export const skipped = (name: string): boolean => SKIPPED.has(name) || name.startsWith(".");

/** The files under `root/folder`, relative to `root`, sorted. */
export async function programFiles(root: string, folder: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
    if (skipped(entry.name)) continue;
    const path = `${folder}/${entry.name}`;
    if (entry.isDirectory()) files.push(...(await programFiles(root, path)));
    else if (entry.isFile()) files.push(path);
  }
  return files.sort();
}

async function digest(ui: string, files: readonly string[]): Promise<string> {
  const hash = new Bun.CryptoHasher("sha256");
  for (const file of files) {
    // A packager names its own interpreter in the first line (Nix does); the program stays the same.
    const program = (await readFile(join(ui, file), "latin1")).replace(/^#!.*/, "");
    const content = new Bun.CryptoHasher("sha256").update(program, "latin1").digest("hex");
    hash.update(`${content} ${file}\n`);
  }
  return hash.digest("hex");
}

async function packageFiles(ui: string, packages: readonly string[]): Promise<string[]> {
  return (await Promise.all(packages.map((name) => programFiles(ui, `packages/${name}`)))).flat();
}

/** Identifies the whole program of `ui`. */
export async function treeDigest(ui: string): Promise<string> {
  return digest(ui, ["package.json", ...(await packageFiles(ui, PACKAGES))]);
}

/** Identifies what a daemon running `ui` has loaded: the same digest means only windows differ. */
export async function logicDigest(ui: string): Promise<string> {
  return digest(ui, [...LOGIC_FILES, ...(await packageFiles(ui, LOGIC))]);
}

type Manifest = Readonly<Record<string, unknown>>;

/** What a package asks to have installed, in a comparable form. */
function asked(manifest: Manifest): string {
  const sorted = (value: unknown) =>
    typeof value === "object" && value !== null ? Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)) : [];
  return JSON.stringify(["dependencies", "devDependencies", "overrides"].map((key) => sorted(manifest[key])));
}

/** The manifests of `ui` whose dependencies are not those installed with `base`: only a full install can add them. */
export async function otherDependencies(ui: string, base: string): Promise<string[]> {
  const manifests = ["package.json", ...PACKAGES.map((name) => `packages/${name}/package.json`)];
  const read = async (root: string, file: string) => asked(JSON.parse(await readFile(join(root, file), "utf8")));
  const same = await Promise.all(manifests.map(async (file) => (await read(ui, file)) === (await read(base, file))));
  return manifests.filter((_, index) => !same[index]);
}
