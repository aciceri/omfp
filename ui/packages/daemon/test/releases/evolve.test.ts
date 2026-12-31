// Making releases from a copy of these very sources, over the tree under test as the installation.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseMark } from "../../../app/index-html.ts";
import { checkoutAt, evolve, NotReleased } from "../../src/releases/evolve.ts";
import { listReleases, releasesDir, releaseWeb } from "../../src/releases/store.ts";
import { logicDigest, PACKAGES, programFiles } from "../../src/releases/tree.ts";

const ROOT = join(import.meta.dir, "../../../../..");
const BASE = join(ROOT, "ui");
/** A type check, a web build and a daemon's start. */
const SLOW = 180_000;

let dir: string;
let source: string;
let dataDir: string;

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-evolve-")));
  source = join(dir, "checkout");
  dataDir = join(dir, "data");
  mkdirSync(dataDir);
  for (const file of ["package.json", "tsconfig.json"]) cpSync(join(BASE, file), join(source, "ui", file));
  for (const name of PACKAGES) {
    for (const file of await programFiles(BASE, `packages/${name}`)) cpSync(join(BASE, file), join(source, "ui", file));
  }
  cpSync(join(ROOT, "docs/brand"), join(source, "docs/brand"), { recursive: true });
  live({});
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The running daemon's data, `applied` migrations in. */
function live(applied: Record<string, number>): void {
  const db = new Database(join(dataDir, "omfp.sqlite"), { create: true });
  db.run("CREATE TABLE IF NOT EXISTS feature_migrations (feature TEXT PRIMARY KEY, applied INTEGER NOT NULL)");
  for (const [feature, step] of Object.entries(applied)) {
    db.run("INSERT INTO feature_migrations VALUES (?, ?)", [feature, step]);
  }
  db.close();
}

const make = () => evolve({ source, baseUi: BASE, dataDir, title: "A change", say: () => {} });
const left = () => (existsSync(releasesDir(dataDir)) ? readdirSync(releasesDir(dataDir)) : []);
const edit = (file: string, change: (text: string) => string) => {
  const path = join(source, "ui/packages", file);
  writeFileSync(path, change(readFileSync(path, "utf8")));
};

// spec: DMN-1850, DMN-1852, DMN-2135
test(
  "edited windows become a release with a page of its own and the same daemon code",
  async () => {
    edit("app/src/strings/shell.ts", (text) => text.replace("omfp was updated.", "Something new."));
    const origin = { commit: "0123456789abcdef0123456789abcdef01234567", landed: true } as const;
    const release = await evolve({ source, baseUi: BASE, dataDir, title: "A change", origin, say: () => {} });
    expect(release.source).toEqual(origin);
    expect(listReleases(dataDir)).toEqual([release]);
    expect(release.logic).toBe(await logicDigest(BASE));
    const web = releaseWeb(dataDir, release.id);
    expect(releaseMark(readFileSync(join(web, "index.html"), "utf8"))).not.toBeNull();
    expect(left()).toEqual([release.id]);
    expect(await checkoutAt(join(source, "ui/packages/app"))).toBe(source);
    expect(await checkoutAt(dir)).toBeUndefined();
  },
  SLOW,
);

// spec: DMN-1850
test(
  "a data folder reached through a link makes a release like any other",
  async () => {
    // As `/tmp` is on macOS: the folder has two names, and the type check must hear only one of them.
    const linked = join(dir, "linked-data");
    symlinkSync(dataDir, linked);
    edit("app/src/strings/shell.ts", (text) => text.replace("omfp was updated.", "Something new."));
    const release = await evolve({ source, baseUi: BASE, dataDir: linked, title: "A change", say: () => {} });
    expect(listReleases(linked)).toEqual([release]);
    expect(listReleases(dataDir)).toEqual([release]);
    expect(readdirSync(releasesDir(dataDir))).toEqual([release.id]);
    expect(existsSync(join(releaseWeb(linked, release.id), "index.html"))).toBe(true);
  },
  SLOW,
);

// spec: DMN-1850
test(
  "a type error and a daemon that does not start leave nothing behind",
  async () => {
    edit("daemon/src/versions.ts", (text) => `${text}\nexport const wrong: number = "text";\n`);
    await expect(make()).rejects.toThrow(/type check failed[\s\S]*versions\.ts/);
    edit("daemon/src/versions.ts", (text) => text.replace(/\nexport const wrong.*\n/, '\nthrow new Error("boom");\n'));
    await expect(make()).rejects.toThrow(/did not start[\s\S]*boom/);
    expect(left()).toEqual([]);
  },
  SLOW,
);

// spec: DMN-1851
test(
  "other dependencies, changed storage and sources older than the data need more than an update",
  async () => {
    live({ kernel: 1 });
    await expect(make()).rejects.toThrow(/`kernel` stores its data/);
    rmSync(join(dataDir, "omfp.sqlite"));
    live({ kernel: 10_000 });
    await expect(make()).rejects.toThrow(/older than the data of `kernel`/);
    edit("app/package.json", (text) => text.replace('"dependencies": {', '"dependencies": { "left-pad": "1.0.0",'));
    const refused = make();
    await expect(refused).rejects.toBeInstanceOf(NotReleased);
    await expect(refused).rejects.toThrow("packages/app/package.json");
    expect(left()).toEqual([]);
  },
  SLOW,
);
