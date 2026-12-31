#!/usr/bin/env bun
/**
 * Runs the daemon (D-41): the installation's own, or the release `<data>/releases/state.json` names. It starts the
 * daemon again when that asks for it, and goes back to the version before when a new one does not come up or crashes
 * while on trial. It stays the installation's file whatever release runs, so a broken release cannot break the way back.
 * A daemon that ends because another installation is installed (DMN-2141) ends the launcher with the same status.
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { launchEnvironment, READY, RELAUNCH, RESTART } from "./releases/child.ts";
import { readRelease, readState, releaseUi, releaseWeb, takenBack, writeState } from "./releases/store.ts";
import { treeDigest } from "./releases/tree.ts";

/** How long a release on trial gets to serve. */
const START_MS = 60_000;

const MAIN = "packages/daemon/src/main.ts";
const baseUi = resolve(import.meta.dir, "../../..");
const args = process.argv.slice(2);

function note(line: string): void {
  process.stderr.write(`omfp: ${line}\n`);
}

/** The last value of the daemon's option `name`, which wins there too. */
function option(name: string): string | undefined {
  let value: string | undefined;
  for (const [at, arg] of args.entries()) {
    if (arg === name) value = args[at + 1];
    else if (arg.startsWith(`${name}=`)) value = arg.slice(name.length + 1);
  }
  return value;
}

/** The data directory, by the same rule as `main.ts`. */
async function dataDirectory(): Promise<string> {
  const named = option("--data");
  if (named !== undefined) return resolve(named);
  const { defaultDataDir } = await import("./places.ts");
  return defaultDataDir();
}

/** The release to run, `null` for the installation: also when the release was made over another one. */
function chosen(dataDir: string, base: string): string | null {
  const { current } = readState(dataDir);
  if (current === null) return null;
  const release = readRelease(dataDir, current);
  if (release === undefined || !existsSync(join(releaseUi(dataDir, current), MAIN))) {
    note(`release ${current} is not complete. Running the installed version.`);
    return null;
  }
  if (release.base !== base) {
    note(`release ${current} was made over another installation. Running the installed version.`);
    return null;
  }
  return current;
}

let child: ReturnType<typeof Bun.spawn> | undefined;
let stopping = false;
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(signal, () => {
    stopping = true;
    child?.kill(signal === "SIGHUP" ? "SIGTERM" : signal);
  });
}

/** One run of the daemon; resolves with its status and whether it served. */
async function run(dataDir: string, base: string, release: string | null, trial: boolean) {
  const ui = release === null ? baseUi : releaseUi(dataDir, release);
  const web = release === null ? [] : ["--web", releaseWeb(dataDir, release)];
  let ready = false;
  const started = Bun.spawn([process.execPath, join(ui, MAIN), ...args, ...web], {
    stdio: ["inherit", "inherit", "inherit"],
    // A process group of its own, so a terminal's Ctrl+C reaches it once, through this process.
    detached: true,
    env: {
      ...process.env,
      ...launchEnvironment({ baseUi, baseWeb: option("--web") ?? null, base, release }),
    },
    ipc: (message) => {
      if (message === READY) ready = true;
    },
  });
  child = started;
  const late = setTimeout(() => {
    if (!trial || ready) return;
    note(`release ${release} did not serve within ${START_MS / 1000} s. Stopping it.`);
    started.kill("SIGKILL");
  }, START_MS);
  const code = await started.exited;
  clearTimeout(late);
  child = undefined;
  return { code, ready };
}

const dataDir = await dataDirectory();
const base = await treeDigest(baseUi);
for (;;) {
  const release = chosen(dataDir, base);
  const { code, ready } = await run(dataDir, base, release, release !== null && readState(dataDir).trial);
  if (stopping) process.exit(code);
  if (code === RESTART) continue;
  if (code === RELAUNCH) {
    // DMN-2141: no failure of a release, so nothing is taken back. The service manager starts what is installed.
    note("another installation of omfp is installed. Leaving, so that the service starts it.");
    process.exit(RELAUNCH);
  }
  // Read again: a daemon that ran long enough ended the trial itself.
  const state = readState(dataDir);
  if (release !== null && state.current === release && state.trial && code !== 0) {
    const message = ready ? "It stopped working soon after it started." : "It did not start.";
    note(`release ${release}: ${message} Going back to ${state.previous ?? "the installed version"}.`);
    writeState(dataDir, takenBack(state, message));
    continue;
  }
  process.exit(code);
}
