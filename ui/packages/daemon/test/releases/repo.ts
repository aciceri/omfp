/** Made-up trunks: a bare repository on this machine's files and checkouts of it, each holding a tiny omfp. */

import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PACKAGES } from "../../src/releases/tree.ts";

/** git as the tests' own user: no configuration of the machine's, a fixed author, no signing. */
const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

/** Runs git in `cwd` and answers what it printed; a failure fails the test with git's own words. */
export function git(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", ...args], { cwd, env: ENV, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

/** The files of a tiny omfp whose daemon is `main`. */
export function program(main = ""): Record<string, string> {
  const files: Record<string, string> = {
    "ui/package.json": "{}",
    "ui/tsconfig.json": "{}",
    "ui/packages/app/index-html.ts": "",
    "ui/packages/daemon/src/main.ts": main,
    "docs/brand/logo.svg": "<svg/>",
  };
  for (const name of PACKAGES) files[`ui/packages/${name}/package.json`] = "{}";
  return files;
}

export function write(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
}

export interface Trunk {
  /** The folder holding the trunk and its checkouts; the test removes it. */
  readonly dir: string;
  /** The trunk's address: a path. */
  readonly url: string;
  /** A checkout of the trunk standing on its head. */
  readonly checkout: string;
}

/** A trunk whose branch `main` holds a tiny omfp, with one checkout of it. */
export function trunk(main = ""): Trunk {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-trunk-")));
  const url = join(dir, "trunk.git");
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", url);
  const checkout = clone({ dir, url }, "checkout");
  commit(checkout, program(main), "the first omfp");
  push(checkout);
  return { dir, url, checkout };
}

/** Another checkout of the trunk, in `dir/name`. */
export function clone(of: Pick<Trunk, "dir" | "url">, name: string): string {
  const checkout = join(of.dir, name);
  git(of.dir, "clone", "--quiet", of.url, checkout);
  git(checkout, "checkout", "--quiet", "-B", "main");
  return checkout;
}

/** Writes `files` into `checkout` and commits everything; answers the commit. */
export function commit(checkout: string, files: Record<string, string>, message: string): string {
  write(checkout, files);
  git(checkout, "add", "--all");
  git(checkout, "commit", "--quiet", "--no-gpg-sign", "-m", message);
  return git(checkout, "rev-parse", "HEAD");
}

/** Lands the checkout's commit on the trunk's `main`. */
export function push(checkout: string): void {
  git(checkout, "push", "--quiet", "origin", "HEAD:refs/heads/main");
}
