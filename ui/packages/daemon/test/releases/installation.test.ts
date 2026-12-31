// `installation.json` as foreign text: what it must say, what is left alone, and that a wrong file is a problem said
// in words and never a crash.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  installedFor,
  MANIFEST,
  type Manifest,
  ownDaemon,
  parseManifest,
  readManifest,
  shortHost,
  shown,
} from "../../src/releases/installation.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const TRUNK = { url: "https://github.com/example/omfp.git", ref: "main" };
const text = (more: Record<string, unknown> = {}) => JSON.stringify({ version: 1, trunk: TRUNK, ...more });

function manifest(more: Record<string, unknown> = {}): Manifest {
  const read = parseManifest(text(more));
  if (read.kind !== "manifest") throw new Error(`no manifest: ${JSON.stringify(read)}`);
  return read.manifest;
}

function problemOf(source: string): string {
  const read = parseManifest(source);
  if (read.kind !== "problem") throw new Error(`no problem: ${JSON.stringify(read)}`);
  return read.problem;
}

// spec: DMN-2133
test("a manifest names its trunk, with four hours of trial and no installed command unless it says so", () => {
  expect(manifest()).toEqual({ trunk: TRUNK, trialHours: 4, installed: {} });
  expect(manifest({ trialHours: 0 }).trialHours).toBe(0);
  expect(manifest({ trialHours: 168 }).trialHours).toBe(168);
  expect(
    manifest({ installed: { septnesis: "~/.nix-profile/bin/omfp", dune: "/opt/omfp/bin/omfp" } }).installed,
  ).toEqual({ septnesis: "~/.nix-profile/bin/omfp", dune: "/opt/omfp/bin/omfp" });
  for (const url of ["ssh://git@example.com:2222/omfp.git", "git@github.com:example/omfp.git", "/srv/git/omfp.git"]) {
    expect(manifest({ trunk: { url, ref: "release/next" } }).trunk).toEqual({ url, ref: "release/next" });
  }
});

// spec: DMN-2133
test("keys the daemon does not read are someone else's and change nothing", () => {
  const more = { mirrors: [{ name: "forge", url: "ssh://example.com/omfp.git" }], hosts: { dune: { ssh: "dune" } } };
  expect(manifest(more)).toEqual(manifest());
});

// spec: DMN-2133
test("a parsed manifest cannot be changed afterwards", () => {
  const parsed = manifest({ installed: { dune: "/opt/omfp" } });
  expect(Object.isFrozen(parsed)).toBe(true);
  expect(Object.isFrozen(parsed.trunk)).toBe(true);
  expect(Object.isFrozen(parsed.installed)).toBe(true);
});

// spec: DMN-2133
test("a file that does not fit is a problem that says which part, and never an exception", () => {
  expect(problemOf("{")).toBe(`${MANIFEST} is not followed: it is not valid JSON.`);
  expect(problemOf("[]")).toContain("must be a JSON object");
  expect(problemOf(JSON.stringify({ trunk: TRUNK }))).toContain(`"version" must be 1 and is undefined`);
  expect(problemOf(JSON.stringify({ version: 2, trunk: TRUNK }))).toContain(`"version" must be 1 and is 2`);
  expect(problemOf(JSON.stringify({ version: 1 }))).toContain(`"trunk" must be an object`);
  expect(problemOf(text({ trunk: { url: TRUNK.url } }))).toContain(
    `"trunk.ref" must be a branch name and is undefined`,
  );
  for (const ref of ["", "-b", "a..b", "a b", "main.lock", "refs//x", "x/", "+main", "a:b", "@{u}"]) {
    expect(problemOf(text({ trunk: { url: TRUNK.url, ref } }))).toContain(`"trunk.ref" must be a branch name`);
  }
  for (const trialHours of [-1, 169, "4", Number.NaN, null]) {
    expect(problemOf(text({ trialHours }))).toContain(`"trialHours" must be a number from 0 to 168`);
  }
  expect(problemOf(text({ installed: ["a"] }))).toContain(`"installed" must map host names`);
  expect(problemOf(text({ installed: { "Dune.fere.me": "/x" } }))).toContain("no short lower-case host name");
  expect(problemOf(text({ installed: { dune: "bin/omfp" } }))).toContain(`"installed.dune" must be an absolute path`);
  expect(problemOf(text({ installed: { dune: 7 } }))).toContain(`"installed.dune" must be an absolute path`);
  expect(problemOf(`${" ".repeat(70_000)}{}`)).toContain("larger than");
});

// spec: DMN-2133
test("a trunk that proves nothing of who answers, or that runs a command, is refused without repeating it", () => {
  const refused = [
    "http://example.com/omfp.git",
    "git://example.com/omfp.git",
    "ext::sh -c 'touch /tmp/owned'",
    "ext::ssh example.com",
    "--upload-pack=touch /tmp/owned",
    "https://example.com/a b",
    "relative/path",
    "",
    7,
  ];
  for (const url of refused) {
    expect(problemOf(text({ trunk: { url, ref: "main" } }))).toContain(`"trunk.url" must be an https:// or ssh://`);
  }
  const secret = problemOf(text({ trunk: { url: "http://someone:hunter2@example.com/omfp.git", ref: "main" } }));
  expect(secret).not.toContain("hunter2");
  expect(problemOf('{"version": 1, "trunk": {"url": "https://x:hunter2@example.com/o.git", "ref": ')).not.toContain(
    "hunter2",
  );
});

// spec: DMN-2133
test("the file is read from the config folder, and neither a missing nor an unreadable one stops anything", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-manifest-")));
  made.push(dir);
  expect(readManifest(undefined)).toEqual({ kind: "absent" });
  expect(readManifest(dir)).toEqual({ kind: "absent" });
  writeFileSync(join(dir, MANIFEST), text());
  expect(readManifest(dir)).toEqual({ kind: "manifest", manifest: manifest() });
  rmSync(join(dir, MANIFEST));
  mkdirSync(join(dir, MANIFEST));
  expect(readManifest(dir)).toEqual({
    kind: "problem",
    problem: `${MANIFEST} is not followed: it cannot be read (EISDIR).`,
  });
});

// spec: DMN-2133
test("a host is known by its short lower-case name, and ~/ is the home folder", () => {
  expect(shortHost("Septnesis.local")).toBe("septnesis");
  expect(shortHost("dune")).toBe("dune");
  const parsed = manifest({ installed: { septnesis: "~/.nix-profile/bin/omfp", dune: "/opt/omfp/bin/omfp" } });
  expect(installedFor(parsed, "Septnesis.local", "/Users/me")).toBe("/Users/me/.nix-profile/bin/omfp");
  expect(installedFor(parsed, "dune.fere.me", "/home/me")).toBe("/opt/omfp/bin/omfp");
  expect(installedFor(parsed, "togepi", "/home/me")).toBeUndefined();
  expect(installedFor(manifest({ installed: {} }), "constructor", "/home/me")).toBeUndefined();
});

// spec: DMN-2134, PRT-756
test("an address is shown without the name and password it may hold", () => {
  expect(shown("https://someone:hunter2@example.com/omfp.git")).toBe("https://example.com/omfp.git");
  expect(shown("ssh://git@example.com:2222/omfp.git")).toBe("ssh://example.com:2222/omfp.git");
  expect(shown("https://example.com/omfp.git")).toBe("https://example.com/omfp.git");
  expect(shown("git@github.com:example/omfp.git")).toBe("git@github.com:example/omfp.git");
  expect(shown("/srv/git/omfp.git")).toBe("/srv/git/omfp.git");
});

// spec: DMN-2137
test("the installation's own daemon is on the default data directory, or was named the installed command", () => {
  const places = "/home/me/.local/share/omfp";
  expect(ownDaemon(places, places, undefined)).toBe(true);
  expect(ownDaemon(`${places}/`, places, undefined)).toBe(true);
  expect(ownDaemon("/home/me/.local/share/omfp/../omfp", places, undefined)).toBe(true);
  // A daemon started beside it, on a folder of its own.
  expect(ownDaemon("/tmp/stage", places, undefined)).toBe(false);
  expect(ownDaemon(`${places}-stage`, places, undefined)).toBe(false);
  // The service's unit named it the installed command: it is the service's, wherever it keeps its data.
  expect(ownDaemon("/srv/omfp", places, "/profile/bin/omfp")).toBe(true);
});
