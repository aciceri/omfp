// The installed version beside the one that runs: what its command is asked and how its answer is read, with stand-in
// commands on this machine's files, and the note that keeps a daemon from leaving twice for the same thing.

import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INSTALLED, OWN_VARIABLES, takeInstalled, VARIABLE } from "../../src/releases/child.ts";
import {
  clearLeft,
  digestIn,
  inspect,
  judge,
  type Probe,
  probing,
  readLeft,
  writeLeft,
} from "../../src/releases/installed.ts";
import { releasesDir } from "../../src/releases/store.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-installed-")));
  made.push(dir);
  return dir;
}

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

/** An executable stand-in for an installed `omfp`: `script` is the body of a shell script. */
function command(dir: string, name: string, script: string): string {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
  return file;
}

// spec: DMN-2141
test("what the installed command prints is one digest on one line, or nothing", () => {
  expect(digestIn(`${A}\n`)).toBe(A);
  expect(digestIn(A)).toBe(A);
  for (const printed of [
    "",
    "\n",
    `${A}\n\n`,
    `${A}\r\n`,
    ` ${A}\n`,
    `${A} \n`,
    `${A.slice(1)}\n`,
    `${A}a\n`,
    `${A.toUpperCase()}\n`,
    `usage: omfp evolve\n${A}\n`,
    `${A}\n${B}\n`,
    `g${A.slice(1)}\n`,
  ]) {
    expect(digestIn(printed), JSON.stringify(printed)).toBeUndefined();
  }
});

// spec: DMN-2141, DMN-2142
test("the rule: the same runs, another waits, and one the daemon left for in vain is not left for again", () => {
  const left = { target: "/store/new/bin/omfp", digest: B, at: "2026-12-31T00:00:00.000Z" };
  expect(judge(A, "/store/new/bin/omfp", A, null)).toEqual({ kind: "same" });
  expect(judge(A, "/store/new/bin/omfp", A, left)).toEqual({ kind: "same" });
  expect(judge(A, "/store/new/bin/omfp", B, null)).toEqual({ kind: "pending" });
  expect(judge(A, "/store/new/bin/omfp", B, left)).toEqual({ kind: "stuck", left });
  // Another target, or another installation behind the same target: that is news.
  expect(judge(A, "/store/newer/bin/omfp", B, left)).toEqual({ kind: "pending" });
  expect(judge(A, "/store/new/bin/omfp", C, left)).toEqual({ kind: "pending" });
});

// spec: DMN-2141
test("the real command is followed through its links and asked `evolve --base`", async () => {
  const dir = folder();
  const real = command(dir, "omfp-1", `[ "$1 $2" = "evolve --base" ] && echo ${A}`);
  const link = join(dir, "omfp");
  symlinkSync(real, link);
  const probe = probing(2_000, 5_000);
  expect(await probe.resolve(link)).toBe(real);
  expect(await probe.base(link)).toBe(A);
  expect(await probe.resolve(join(dir, "nowhere"))).toBeUndefined();
  expect(await probe.base(join(dir, "nowhere"))).toBeUndefined();
});

// spec: DMN-2141
test("a command that says anything else, fails or does not answer is not believed", async () => {
  const dir = folder();
  const probe = probing(2_000, 300);
  expect(await probe.base(command(dir, "old", `echo "usage: omfp evolve [<checkout>]" >&2; exit 2`))).toBeUndefined();
  expect(await probe.base(command(dir, "chatty", `echo "omfp 0.5.3"; echo ${A}`))).toBeUndefined();
  expect(await probe.base(command(dir, "failing", `echo ${A}; exit 1`))).toBeUndefined();
  expect(await probe.base(command(dir, "short", `echo ${A.slice(2)}`))).toBeUndefined();
  // It hangs: nobody waits longer than the probe's time, and it is ended.
  const before = Date.now();
  expect(await probe.base(command(dir, "hung", "exec sleep 600"))).toBeUndefined();
  expect(Date.now() - before).toBeLessThan(5_000);
  const plain = join(dir, "plain");
  writeFileSync(plain, "not a program");
  expect(await probe.base(plain)).toBeUndefined();
});

/** A stand-in for the installed command: it leads to `target` and names `digest`. */
function standIn(answer: { target: string | undefined; digest: string | undefined }): Probe & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    resolve: async (command) => {
      asked.push(command);
      return answer.target;
    },
    base: async () => answer.digest,
  };
}

// spec: DMN-2141
test("a look at the installed command says what it is to the daemon that runs", async () => {
  const dataDir = folder();
  mkdirSync(releasesDir(dataDir));
  const answer: { target: string | undefined; digest: string | undefined } = { target: "/store/a/bin/omfp", digest: A };
  const probe = standIn(answer);
  expect(await inspect("/profile/bin/omfp", A, dataDir, probe)).toEqual({ kind: "same", digest: A });
  expect(probe.asked).toEqual(["/profile/bin/omfp"]);
  Object.assign(answer, { target: "/store/b/bin/omfp", digest: B });
  expect(await inspect("/profile/bin/omfp", A, dataDir, probe)).toEqual({
    kind: "pending",
    target: "/store/b/bin/omfp",
    digest: B,
  });
  answer.digest = undefined;
  expect(await inspect("/profile/bin/omfp", A, dataDir, probe)).toEqual({
    kind: "unknown",
    problem:
      "The installed command /profile/bin/omfp did not say which installation it is (`evolve --base`), so nothing is adopted. It may be older than this daemon.",
  });
  answer.target = undefined;
  expect(await inspect("/profile/bin/omfp", A, dataDir, probe)).toEqual({
    kind: "unknown",
    problem: "The installed command /profile/bin/omfp leads nowhere, so nothing is adopted.",
  });
});

// spec: DMN-2142
test("a daemon that left for an installation and was started as itself again stays, and says why", async () => {
  const dataDir = folder();
  mkdirSync(releasesDir(dataDir));
  const answer = { target: "/store/b/bin/omfp", digest: B };
  const probe = standIn(answer);
  expect(readLeft(dataDir)).toBeNull();
  expect((await inspect("/profile/bin/omfp", A, dataDir, probe)).kind).toBe("pending");
  // It leaves, and writes down what for.
  const left = { target: answer.target, digest: B, at: "2026-12-31T02:00:00.000Z" };
  writeLeft(dataDir, left);
  expect(readLeft(dataDir)).toEqual(left);

  // The next start is the same installation again: leaving did not help.
  expect(await inspect("/profile/bin/omfp", A, dataDir, probe)).toEqual({
    kind: "stuck",
    target: "/store/b/bin/omfp",
    digest: B,
    problem: `The service starts another installation than the one the installed command names. /profile/bin/omfp leads to /store/b/bin/omfp and names ${B}. This daemon left for it at 2026-12-31T02:00:00.000Z and was started as ${A} again, so it stays. Check which command the service starts.`,
  });
  expect(readLeft(dataDir)).toEqual(left);
  expect((await inspect("/profile/bin/omfp", A, dataDir, probe)).kind).toBe("stuck");

  // The command changed: that is another installation to leave for, and the note is gone.
  Object.assign(answer, { target: "/store/c/bin/omfp", digest: C });
  expect((await inspect("/profile/bin/omfp", A, dataDir, probe)).kind).toBe("pending");
  expect(readLeft(dataDir)).toBeNull();

  // Started as what the command names: the note explains nothing any more.
  writeLeft(dataDir, { target: answer.target, digest: C, at: "t" });
  expect(await inspect("/profile/bin/omfp", C, dataDir, probe)).toEqual({ kind: "same", digest: C });
  expect(readLeft(dataDir)).toBeNull();
});

// spec: DMN-2142
test("a note that does not fit is no note, and clearing one that is not there is nothing", () => {
  const dataDir = folder();
  mkdirSync(releasesDir(dataDir));
  clearLeft(dataDir);
  const file = join(releasesDir(dataDir), "relaunch.json");
  for (const value of [null, [], 7, {}, { target: "/x", digest: "abc", at: "t" }, { target: 7, digest: A, at: "t" }]) {
    writeFileSync(file, JSON.stringify(value));
    expect(readLeft(dataDir), JSON.stringify(value)).toBeNull();
  }
  for (const value of [
    { digest: A, at: "t" },
    { target: "/x", digest: A },
    { target: "/x", digest: A, at: 7 },
  ]) {
    writeFileSync(file, JSON.stringify(value));
    expect(readLeft(dataDir), JSON.stringify(value)).toBeNull();
  }
  writeFileSync(file, "{");
  expect(readLeft(dataDir)).toBeNull();
  // Where the note cannot be kept, whoever asked hears of it.
  writeFileSync(join(dataDir, "a-file"), "");
  expect(() => writeLeft(join(dataDir, "a-file"), { target: "/x", digest: A, at: "t" })).toThrow();
  // A data directory that never held a release gets the folder for it.
  writeLeft(join(dataDir, "fresh"), { target: "/x", digest: A, at: "t" });
  expect(readLeft(join(dataDir, "fresh"))).toEqual({ target: "/x", digest: A, at: "t" });
});

// spec: DMN-2143
test("the unit's word on the installed command is taken out of what commands inherit", async () => {
  const env: Record<string, string | undefined> = { [INSTALLED]: "/profile/bin/omfp", PATH: "/bin" };
  expect(takeInstalled(env)).toBe("/profile/bin/omfp");
  expect(env).toEqual({ PATH: "/bin" });
  expect(takeInstalled(env)).toBeUndefined();
  expect(takeInstalled({ [INSTALLED]: "" })).toBeUndefined();
  expect(OWN_VARIABLES).toEqual([VARIABLE, INSTALLED]);

  // The environment jobs, terminals and agents' commands run in, as a daemon started with both variables computes it.
  const module = join(import.meta.dir, "../../src/kernel/script-env.ts");
  const run = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { LAUNCH_ENV } = await import(${JSON.stringify(module)}); console.log(JSON.stringify(Object.keys(LAUNCH_ENV).filter((name) => name.startsWith("OMFP_")).sort()));`,
    ],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
      env: {
        PATH: process.env.PATH ?? "",
        OMFP_INSTALLED: "/profile/bin/omfp",
        OMFP_LAUNCHED: "{}",
        OMFP_SYSTEMD_SERVICE: "1",
      },
    },
  );
  expect(JSON.parse(await new Response(run.stdout).text())).toEqual(["OMFP_SYSTEMD_SERVICE"]);
  expect(await run.exited).toBe(0);
});
