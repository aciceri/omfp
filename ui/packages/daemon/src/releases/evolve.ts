/**
 * Makes a release from edited sources (D-41): copies the program out of a checkout into the data directory, links it to
 * the dependencies the installation has, and tries it before anyone runs it. It is type-checked, its web bundle is
 * built, and its daemon is started once on empty places of its own. Only then does it get its name, so a release that
 * exists is one that worked. The running daemon and its data are not touched.
 */

import { Database } from "bun:sqlite";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type Release, releaseId, releasesDir, type Source } from "./store.ts";
import { logicDigest, otherDependencies, PACKAGES, programFiles, treeDigest } from "./tree.ts";

/** How long the new daemon gets to serve on its empty places. */
const TRY_MS = 60_000;
const MAIN = "packages/daemon/src/main.ts";
/** The packages checked: the desktop shell needs Electron's types, which an installation does not carry. */
const CHECKED = PACKAGES.filter((name) => name !== "desktop");
/** How much of a failed step's output an error repeats. */
const OUTPUT = 6_000;

/** Why the sources did not become a release; the message says what to do. */
export class NotReleased extends Error {}

export interface EvolveOptions {
  /** A checkout of omfp. */
  readonly source: string;
  /** The `ui` folder of the installation the release is made over. */
  readonly baseUi: string;
  readonly dataDir: string;
  readonly title: string;
  /** Where the sources came from, when the caller established it: the release's `source` (DMN-2135). */
  readonly origin?: Source;
  /** Hears each step as it begins. */
  readonly say: (step: string) => void;
}

async function exists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined)) !== undefined;
}

/** The checkout holding `folder`; `undefined` outside one. */
export async function checkoutAt(folder: string): Promise<string | undefined> {
  for (let at = resolve(folder); ; at = dirname(at)) {
    if (await exists(join(at, "ui", MAIN))) return at;
    if (dirname(at) === at) return undefined;
  }
}

/** Runs one step; its output is only worth showing when it fails. */
async function step(what: string, command: string[], cwd: string, env: Record<string, string> = {}): Promise<void> {
  const run = Bun.spawn(command, {
    cwd,
    env: { ...process.env, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  if (code !== 0)
    throw new NotReleased(`${what} failed. Nothing changed.\n\n${`${out}\n${err}`.trim().slice(0, OUTPUT)}`);
}

/** Copies the program of `from` (a `ui` folder) to `to`. */
async function copyProgram(from: string, to: string): Promise<void> {
  const files = ["package.json", "tsconfig.json"];
  for (const name of PACKAGES) files.push(...(await programFiles(from, `packages/${name}`)));
  for (const folder of new Set(files.map((file) => dirname(join(to, file))))) await mkdir(folder, { recursive: true });
  await Promise.all(files.map((file) => copyFile(join(from, file), join(to, file))));
}

/** Copies the links under `from`, which name packages relative to where they stand, and nothing else. */
async function copyLinks(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (entry.name === ".bin") continue;
    if (entry.isDirectory()) await copyLinks(join(from, entry.name), join(to, entry.name));
    else if (entry.isSymbolicLink()) await symlink(await readlink(join(from, entry.name)), join(to, entry.name));
  }
}

/** Gives `ui` the dependencies of `base`; the packages' links to each other then stay inside `ui`. */
async function linkDependencies(ui: string, base: string): Promise<void> {
  await symlink(join(base, "node_modules"), join(ui, "node_modules"));
  for (const name of PACKAGES) {
    const from = join(base, "packages", name, "node_modules");
    if (await exists(from)) await copyLinks(from, join(ui, "packages", name, "node_modules"));
  }
}

async function typecheck(ui: string): Promise<void> {
  const config = join(ui, "tsconfig.release.json");
  const include = CHECKED.flatMap((name) =>
    ["*.ts", "src/**/*.ts", "src/**/*.tsx"].map((glob) => `packages/${name}/${glob}`),
  );
  await writeFile(config, JSON.stringify({ extends: "./tsconfig.json", include }));
  const compiler = join(ui, "node_modules/typescript");
  const { bin } = (await Bun.file(join(compiler, "package.json")).json()) as { bin: { tsc: string } };
  await step("The type check", [process.execPath, join(compiler, bin.tsc), "--noEmit", "-p", config], ui);
}

/** The steps of data migration a store has taken, by feature. */
function migrations(dataDir: string): Map<string, number> {
  const db = new Database(join(dataDir, "omfp.sqlite"), { readonly: true });
  try {
    const rows = db
      .query<{ feature: string; applied: number }, []>("SELECT feature, applied FROM feature_migrations")
      .all();
    return new Map(rows.map(({ feature, applied }) => [feature, applied]));
  } finally {
    db.close();
  }
}

/**
 * Refuses a daemon that would change data the version before still reads, since an undo could then not start, and one
 * older than the data. A new feature's own tables hurt nobody.
 */
function checkMigrations(live: ReadonlyMap<string, number>, tried: ReadonlyMap<string, number>): void {
  for (const [feature, applied] of tried) {
    const now = live.get(feature);
    if (now === undefined || now === applied) continue;
    throw new NotReleased(
      applied > now
        ? `These sources change how \`${feature}\` stores its data, which an undo could not take back. Install this version in full instead. Nothing changed.`
        : `These sources are older than the data of \`${feature}\`. Update the checkout first. Nothing changed.`,
    );
  }
}

/** Starts the daemon of `ui` once on empty places; answers the migrations it knows. */
async function tryDaemon(ui: string, web: string): Promise<Map<string, number>> {
  const places = await mkdtemp(join(tmpdir(), "omfp-try-"));
  const data = join(places, "data");
  const { OMFP_URL: _url, OMFP_TOKEN: _token, ...env } = process.env;
  const run = Bun.spawn(
    [
      ...[process.execPath, join(ui, MAIN), "--listen", "127.0.0.1:0", "--web", web, "--data", data],
      ...["--home", join(places, "home"), "--config", join(places, "config")],
    ],
    { cwd: places, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const errors = new Response(run.stderr).text();
  const late = setTimeout(() => run.kill("SIGKILL"), TRY_MS);
  try {
    let line = "";
    for await (const chunk of run.stdout.pipeThrough(new TextDecoderStream())) {
      line += chunk;
      if (line.includes("\n")) break;
    }
    const [socket] = line.split(" ");
    if (socket === undefined || !socket.startsWith("ws://")) {
      run.kill("SIGKILL");
      throw new NotReleased(
        `The new daemon did not start. Nothing changed.\n\n${(await errors).trim().slice(-OUTPUT)}`,
      );
    }
    const page = await fetch(socket.replace(/^ws:/, "http:").replace(/\/api\/ws$/, "/"));
    if (!page.ok) throw new NotReleased(`The new daemon answers its page with ${page.status}. Nothing changed.`);
    run.kill("SIGTERM");
    await run.exited;
    return migrations(data);
  } finally {
    clearTimeout(late);
    run.kill("SIGKILL");
    await run.exited;
    await rm(places, { recursive: true, force: true });
  }
}

/** Makes the release; throws {@link NotReleased} when the sources do not make one. */
export async function evolve({ source, baseUi, dataDir, title, origin, say }: EvolveOptions): Promise<Release> {
  const from = join(source, "ui");
  const other = await otherDependencies(from, baseUi);
  if (other.length > 0) {
    throw new NotReleased(
      `These sources need other dependencies than the ones installed (${other.join(", ")}). Install this version in full instead. Nothing changed.`,
    );
  }
  await mkdir(releasesDir(dataDir), { recursive: true, mode: 0o700 });
  // One name for the folder, whichever links lead to it (`/tmp` on macOS is one). The type check follows the packages'
  // links to where the files really are, and would otherwise meet every declaration under two names.
  const releases = await realpath(releasesDir(dataDir));
  const staged = await mkdtemp(join(releases, ".staged-"));
  try {
    const ui = join(staged, "ui");
    const web = join(staged, "web");
    say("Copying the sources");
    await copyProgram(from, ui);
    await linkDependencies(ui, baseUi);
    // The web build takes the icons from here.
    await cp(join(source, "docs/brand"), join(staged, "docs/brand"), { recursive: true });
    const [digest, logic, base] = await Promise.all([treeDigest(ui), logicDigest(ui), treeDigest(baseUi)]);
    say("Checking the types");
    await typecheck(ui);
    say("Building the windows");
    await step("The web build", [process.execPath, "build.ts"], join(ui, "packages/app"), { OMFP_WEB_OUT: web });
    say("Starting it once on empty data");
    checkMigrations(migrations(dataDir), await tryDaemon(ui, web));
    const createdAt = new Date();
    const release: Release = {
      id: releaseId(createdAt, digest),
      title,
      createdAt: createdAt.toISOString(),
      base,
      logic,
      ...(origin === undefined ? {} : { source: origin }),
    };
    await writeFile(join(staged, "release.json"), `${JSON.stringify(release, null, 2)}\n`);
    await rename(staged, join(releases, release.id));
    return release;
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}
