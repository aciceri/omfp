// The launcher as a process around made-up daemons: which one runs, starting again, and the way back.

import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { NO_RELEASE, readState, type State, writeState } from "../../src/releases/store.ts";
import { ID, type Installation, installation, stage } from "./support.ts";

const made: Installation[] = [];
afterEach(() => {
  for (const { dir } of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A daemon that notes `name` in `runs`, says it serves, then runs `then`. */
const daemon = (name: string, then: string) => `
import { appendFileSync } from "node:fs";
import { join } from "node:path";
const data = process.argv[process.argv.indexOf("--data") + 1];
const log = join(data, "runs");
appendFileSync(log, ${JSON.stringify(`${name}\n`)});
process.send("omfp-ready");
await Bun.sleep(0);
${then}
`;
const EXIT = (code: number) => `process.exit(${code});`;

function install(main: string): Installation {
  const at = installation(main);
  made.push(at);
  return at;
}

/** Runs the launcher until it ends by itself. */
async function launch(at: Installation): Promise<{ code: number; runs: string[] }> {
  const run = Bun.spawn(
    [process.execPath, join(at.ui, "packages/daemon/src/launch.ts"), "--web", at.web, "--data", at.dataDir],
    { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
  );
  const code = await run.exited;
  const log = join(at.dataDir, "runs");
  return { code, runs: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
}

const on = (current: string, more: Partial<State> = {}): State => ({ ...NO_RELEASE, current, ...more });

// spec: DMN-1854
test("starts the daemon again on what the state then names", async () => {
  const again = `
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(data, "releases/state.json"), JSON.stringify(${JSON.stringify(on(ID(1)))}));
    process.exit(75);`;
  const at = install(daemon("installed", again));
  await stage(at, ID(1), "one", daemon("one", EXIT(0)));
  expect(await launch(at)).toEqual({ code: 0, runs: ["installed", "one"] });
});

// spec: DMN-1854
test("takes a release that fails on trial back, step by step to the installed version", async () => {
  const at = install(daemon("installed", EXIT(0)));
  await stage(at, ID(1), "one", daemon("one", EXIT(1)));
  await stage(at, ID(2), "two", "throw new Error('never starts');");
  writeState(at.dataDir, on(ID(2), { previous: ID(1), trial: true }));
  expect(await launch(at)).toEqual({ code: 0, runs: ["one", "installed"] });
  expect(readState(at.dataDir)).toMatchObject({ current: null, trial: false, problem: { release: ID(1) } });
});

// spec: DMN-1854
test("a trusted release's failure ends the launcher with its status", async () => {
  const at = install(daemon("installed", EXIT(0)));
  await stage(at, ID(1), "one", daemon("one", EXIT(3)));
  writeState(at.dataDir, on(ID(1)));
  expect(await launch(at)).toEqual({ code: 3, runs: ["one"] });
  expect(readState(at.dataDir).current).toBe(ID(1));
});

// spec: DMN-2141
test("a daemon that ends for another installation ends the launcher with that status, and nothing is taken back", async () => {
  const at = install(daemon("installed", EXIT(0)));
  // Even a release still on trial: leaving for the installed version is no failure of it.
  await stage(at, ID(1), "one", daemon("one", EXIT(76)));
  writeState(at.dataDir, on(ID(1), { previous: null, trial: true }));
  expect(await launch(at)).toEqual({ code: 76, runs: ["one"] });
  expect(readState(at.dataDir)).toEqual(on(ID(1), { trial: true }));

  writeState(at.dataDir, NO_RELEASE);
  const leaving = install(daemon("installed", EXIT(76)));
  expect(await launch(leaving)).toEqual({ code: 76, runs: ["installed"] });
});

// spec: DMN-1855
test("another installation runs itself, and so does one whose release is gone", async () => {
  const at = install(daemon("installed", EXIT(0)));
  await stage(at, ID(1), "one", daemon("one", EXIT(0)), "another installation");
  for (const id of [ID(1), ID(2)]) {
    writeState(at.dataDir, on(id));
    expect((await launch(at)).runs.at(-1)).toBe("installed");
  }
});

// spec: DMN-1854
test("a stop reaches the daemon and ends the launcher", async () => {
  const at = install(
    daemon(
      "installed",
      `process.on("SIGTERM", () => { appendFileSync(log, "stopped\\n"); process.exit(0); });
       appendFileSync(log, "listening\\n");
       process.stdout.write("up\\n");
       setInterval(() => {}, 1000);`,
    ),
  );
  const run = Bun.spawn([process.execPath, join(at.ui, "packages/daemon/src/launch.ts"), "--data", at.dataDir], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  await run.stdout.getReader().read();
  run.kill("SIGTERM");
  expect(await run.exited).toBe(0);
  expect(readFileSync(join(at.dataDir, "runs"), "utf8")).toBe("installed\nlistening\nstopped\n");
});
