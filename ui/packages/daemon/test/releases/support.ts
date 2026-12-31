/** A made-up installation: the launcher's real files around a `main.ts` the test writes. */

import { cpSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseDir, releaseUi, releaseWeb } from "../../src/releases/store.ts";
import { logicDigest, PACKAGES, treeDigest } from "../../src/releases/tree.ts";

const SRC = join(import.meta.dir, "../../src");

export interface Installation {
  readonly dir: string;
  readonly ui: string;
  readonly web: string;
  readonly dataDir: string;
}

function program(ui: string, main: string): void {
  writeFileSync(join(mkdir(ui), "package.json"), "{}");
  for (const name of PACKAGES) writeFileSync(join(mkdir(join(ui, "packages", name)), "package.json"), "{}");
  writeFileSync(join(ui, "packages/app/index-html.ts"), "");
  writeFileSync(join(mkdir(join(ui, "packages/daemon/src")), "main.ts"), main);
}

function mkdir(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

export function installation(main = ""): Installation {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-releases-")));
  const ui = join(dir, "ui");
  program(ui, main);
  for (const file of ["launch.ts", "places.ts", "releases"]) {
    cpSync(join(SRC, file), join(ui, "packages/daemon/src", file), { recursive: true });
  }
  const web = page(join(dir, "web"), "installed");
  return { dir, ui, web, dataDir: mkdir(join(dir, "data")) };
}

/** A web bundle whose page is marked with a digest of `name`, plus one file of its own. */
export function page(web: string, name: string): string {
  mkdir(web);
  writeFileSync(join(web, "index.html"), `<meta name="omfp-release" content="${markOf(name)}">${name}`);
  writeFileSync(join(web, `chunk-${name}.js`), name);
  return web;
}

export const markOf = (name: string): string => new Bun.CryptoHasher("sha256").update(name).digest("hex").slice(0, 16);

/** Stages a release whose daemon is `main`; the installation's own code when absent. */
export async function stage(at: Installation, id: string, name: string, main?: string, base?: string): Promise<string> {
  const ui = releaseUi(at.dataDir, id);
  if (main === undefined) cpSync(at.ui, mkdir(ui), { recursive: true });
  else program(ui, main);
  page(releaseWeb(at.dataDir, id), name);
  const release = {
    id,
    title: name,
    createdAt: "2026-12-25T00:00:00.000Z",
    base: base ?? (await treeDigest(at.ui)),
    logic: await logicDigest(ui),
  };
  writeFileSync(join(releaseDir(at.dataDir, id), "release.json"), JSON.stringify(release));
  return id;
}

export const ID = (n: number): string => `20261225-0000${String(n).padStart(2, "0")}-0123abcd`;
