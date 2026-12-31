// `omfp evolve` as a person or an agent runs it, in front of made-up trunks: what it refuses before any work, what it
// says then, and what it tells of its own installation.

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MANIFEST } from "../../../daemon/src/releases/installation.ts";
import { treeDigest } from "../../../daemon/src/releases/tree.ts";
import { commit, git, program, type Trunk, trunk, write } from "../../../daemon/test/releases/repo.ts";
import { refusal } from "../../src/evolve.ts";

const CLI = resolve(import.meta.dir, "../../src/cli.ts");
const UI = resolve(import.meta.dir, "../../../..");

const made: Trunk[] = [];
afterEach(() => {
  for (const { dir } of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A trunk, its checkout, and an installation's places whose manifest names that trunk. */
function installation(manifest?: (url: string) => string) {
  const one = trunk();
  made.push(one);
  const config = join(one.dir, "config");
  const data = join(one.dir, "data");
  mkdirSync(config);
  mkdirSync(data);
  const named = manifest ?? ((url) => JSON.stringify({ version: 1, trunk: { url, ref: "main" }, trialHours: 2 }));
  writeFileSync(join(config, MANIFEST), named(one.url));
  return { ...one, config, data };
}

/** Runs `omfp evolve` with `args` on the made-up places; answers its status and what it said. */
async function evolve(at: { config: string; data: string }, ...args: string[]) {
  const run = Bun.spawn([process.execPath, CLI, "evolve", ...args, "--data-dir", at.data, "--config-dir", at.config], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  const [out, err, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  return { code, out, err };
}

/** What `evolve` itself says of a tiny omfp once the trunk let it through: its dependencies are not the installed ones. */
const PAST_THE_TRUNK = "need other dependencies than the ones installed";

// spec: DMN-2136
test("`omfp evolve --base` names the installation the command belongs to, and needs no daemon", async () => {
  const at = installation();
  const { code, out } = await evolve(at, "--base");
  expect(code).toBe(0);
  expect(out).toBe(`${await treeDigest(UI)}\n`);
  expect(out).toMatch(/^[0-9a-f]{64}\n$/);
});

// spec: DMN-2134
test("a clean checkout on the trunk goes on to be made, and so does any checkout where no trunk is named", async () => {
  const at = installation();
  const landed = await evolve(at, at.checkout, "--check");
  expect(landed.code).toBe(1);
  expect(landed.err).toContain(PAST_THE_TRUNK);

  rmSync(join(at.config, MANIFEST));
  commit(at.checkout, { "ui/packages/daemon/src/main.ts": "// mine" }, "mine");
  write(at.checkout, { "ui/packages/daemon/src/new.ts": "" });
  const unnamed = await evolve(at, at.checkout, "--check");
  expect(unnamed.err).toContain(PAST_THE_TRUNK);
});

// spec: DMN-2134
test("a commit the trunk does not contain is refused before any work, with the reason and both ways on", async () => {
  const at = installation();
  const head = git(at.checkout, "rev-parse", "HEAD");
  const mine = commit(at.checkout, { "ui/packages/daemon/src/main.ts": "// mine" }, "mine");
  const refused = await evolve(at, at.checkout, "--check");
  expect(refused.code).toBe(1);
  expect(refused.err).toContain(
    `omfp evolve: This checkout stands on ${mine.slice(0, 8)}, which the trunk (${at.url} main, now at ${head.slice(0, 8)}) does not contain.`,
  );
  expect(refused.err).toContain("would run code that is on no trunk");
  expect(refused.err).toContain("Land it first");
  expect(refused.err).toContain("omfp evolve --unlanded");
  expect(refused.err).toContain("after 2 hours");
  expect(refused.err).not.toContain(PAST_THE_TRUNK);
  expect(existsSync(join(at.data, "releases"))).toBe(false);

  const trial = await evolve(at, at.checkout, "--check", "--unlanded");
  expect(trial.err).toContain(PAST_THE_TRUNK);
});

// spec: DMN-2134
test("files that no commit holds are refused by name, and a trial takes them", async () => {
  const at = installation();
  write(at.checkout, { "ui/packages/daemon/src/main.ts": "// edited", "ui/packages/daemon/src/new.ts": "" });
  const refused = await evolve(at, at.checkout, "--check");
  expect(refused.code).toBe(1);
  expect(refused.err).toContain(
    "This checkout holds 2 files under ui and docs/brand that no commit holds as they are:",
  );
  expect(refused.err).toContain("   M ui/packages/daemon/src/main.ts");
  expect(refused.err).toContain("  ?? ui/packages/daemon/src/new.ts");
  expect(refused.err).toContain("copies the folder, not the commit");
  expect(existsSync(join(at.data, "releases"))).toBe(false);
  expect((await evolve(at, at.checkout, "--check", "--unlanded")).err).toContain(PAST_THE_TRUNK);
});

// spec: DMN-2134
test("a trunk that cannot be asked, and a manifest that does not fit, prove nothing and refuse", async () => {
  const gone = installation((url) => JSON.stringify({ version: 1, trunk: { url: `${url}.gone`, ref: "main" } }));
  const unreachable = await evolve(gone, gone.checkout, "--check");
  expect(unreachable.code).toBe(1);
  expect(unreachable.err).toContain("did not say where it is, so nothing shows that this checkout is on it");
  expect(unreachable.err).toContain("Try again when the trunk answers.");
  expect((await evolve(gone, gone.checkout, "--check", "--unlanded")).err).toContain(PAST_THE_TRUNK);

  const wrong = installation(() => JSON.stringify({ version: 3 }));
  const misnamed = await evolve(wrong, wrong.checkout, "--check");
  expect(misnamed.code).toBe(1);
  expect(misnamed.err).toContain(`${MANIFEST} is not followed: "version" must be 1 and is 3.`);
  expect(misnamed.err).toContain("nothing says which trunk this installation follows");
  expect((await evolve(wrong, wrong.checkout, "--check", "--unlanded")).err).toContain(PAST_THE_TRUNK);
});

// spec: DMN-2134
test("only a release that is made can be a trial", async () => {
  const at = installation();
  for (const mode of ["--list", "--undo", "--base"]) {
    const { code, err } = await evolve(at, mode, "--unlanded");
    expect(code).not.toBe(0);
    expect(err).toContain("usage: omfp");
  }
});

// spec: DMN-2134
test("each refusal says what was found, why it matters and the two ways on", () => {
  const at = { url: "https://someone:hunter2@example.com/omfp.git", ref: "main" };
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  expect(refusal({ kind: "unlanded", commit: a, head: b }, at, 4)).toBe(
    [
      "This checkout stands on aaaaaaaa, which the trunk (https://example.com/omfp.git main, now at bbbbbbbb) does not contain. A release made from it would run code that is on no trunk: no other machine has it, and the next change that lands takes its place. Nothing changed.",
      "",
      "Land it first: once the trunk contains it, the daemon takes it from there by itself.",
      "Or try it as it is with `omfp evolve --unlanded`: that release is a trial, and the daemon goes back to the trunk when the trunk moves or after 4 hours.",
    ].join("\n"),
  );
  expect(refusal({ kind: "edited", files: [" M ui/package.json"], more: 0 }, at, 1)).toBe(
    [
      "This checkout holds 1 file under ui and docs/brand that no commit holds as it is:",
      "   M ui/package.json",
      "`omfp evolve` copies the folder, not the commit, so a release made now would run them although no commit and no trunk has them. Nothing changed.",
      "",
      "Commit what should stay, remove the rest, and land the commit: once the trunk contains it, the daemon takes it from there by itself.",
      "Or try it as it is with `omfp evolve --unlanded`: that release is a trial, and the daemon goes back to the trunk when the trunk moves or after 1 hour.",
    ].join("\n"),
  );
  expect(refusal({ kind: "edited", files: ["?? ui/a.ts", "?? ui/b.ts"], more: 3 }, at, 0)).toContain(
    "This checkout holds 5 files under ui and docs/brand that no commit holds as they are:\n  ?? ui/a.ts\n  ?? ui/b.ts\n  and 3 more\n",
  );
  expect(refusal({ kind: "edited", files: ["?? ui/a.ts"], more: 0 }, at, 0)).toContain(
    "the daemon goes back to the trunk when the trunk moves or at its next look at the trunk.",
  );
  expect(refusal({ kind: "no-checkout" }, at, 4)).toBe(
    [
      "This folder is no git checkout whose commit holds its ui folder, so nothing says its code is on the trunk (https://example.com/omfp.git main). A release made from it would run code that is on no trunk. Nothing changed.",
      "",
      "Make the change in a checkout of the trunk and land it there: once the trunk contains it, the daemon takes it from there by itself.",
      "Or try it as it is with `omfp evolve --unlanded`: that release is a trial, and the daemon goes back to the trunk when the trunk moves or after 4 hours.",
    ].join("\n"),
  );
  expect(refusal({ kind: "unreachable", detail: "fatal: no route to host" }, at, 4)).toBe(
    [
      "The trunk (https://example.com/omfp.git main) did not say where it is, so nothing shows that this checkout is on it:",
      "",
      "fatal: no route to host",
      "",
      "Nothing changed. Try again when the trunk answers.",
      "Or try it as it is with `omfp evolve --unlanded`: that release is a trial, and the daemon goes back to the trunk when the trunk moves or after 4 hours.",
    ].join("\n"),
  );
});

// spec: DMN-2134
test("a folder that is no checkout is refused where a trunk is named", async () => {
  const at = installation();
  const plain = join(at.dir, "plain");
  write(plain, program());
  const refused = await evolve(at, plain, "--check");
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("This folder is no git checkout whose commit holds its ui folder");
});
