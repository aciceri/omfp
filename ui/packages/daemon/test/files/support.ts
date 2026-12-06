/**
 * Helpers of the files tests: git in a temporary folder (no user configuration, fixed identity), and a raw protocol
 * socket after `system.hello` with the hello result (its `fileBase`).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type HelloResult, PROTOCOL_VERSION } from "@omfp/protocol";
import type { Daemon } from "../../src/index.ts";
import { RawSocket, resultOf, type TestDaemon, testDaemon } from "../kernel/support.ts";

const WORKSPACE_HOST = new URL("../../src/hosts/workspace.ts", import.meta.url);

export async function gitTestDaemon(): Promise<TestDaemon> {
  const configDir = mkdtempSync(join(tmpdir(), "omfp-git-provider-"));
  const userInit = join(configDir, "init.ts");
  writeFileSync(
    userInit,
    `
    import { gitPlugin } from "@omfp/flavor";
    export default (ctx) => { ctx.plugin(gitPlugin); };
  `,
  );
  try {
    const test = await testDaemon({ workspaceHost: WORKSPACE_HOST, configDir, userInit });
    return {
      ...test,
      async stop() {
        try {
          await test.stop();
        } finally {
          rmSync(configDir, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    rmSync(configDir, { recursive: true, force: true });
    throw error;
  }
}

/** Runs git in `dir`, failing the test when git fails. */
export function git(dir: string, ...args: string[]): string {
  const run = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
    },
  );
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
  return run.stdout.toString();
}

/** Writes `files` (path relative to `dir` → content), creating their folders. */
export function writeFiles(dir: string, files: Record<string, string | Uint8Array>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

/** A new git repository at `dir` with `files` committed. */
export function repository(dir: string, files: Record<string, string | Uint8Array>): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFiles(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "first");
}

/** A raw socket after `system.hello`, with its result. */
export async function hello(daemon: Daemon): Promise<{ socket: RawSocket; hello: HelloResult }> {
  const socket = await RawSocket.open(daemon.url);
  const response = await socket.request("system.hello", {
    token: daemon.token,
    protocol: PROTOCOL_VERSION,
    client: "files",
  });
  return { socket, hello: resultOf(response) as HelloResult };
}
