/**
 * Helpers of the thread management tests: a daemon of the kernel tests (fake or real hosts) whose `KernelContext` the
 * test holds, protocol clients closed after each test, and pi session files written by hand.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "../../../client/src/index.ts";
import type { DaemonOptions } from "../../src/index.ts";
import type { Feature, KernelContext } from "../../src/kernel/context.ts";
import { removeDir, type TestDaemon, testDaemon, client as wsClient } from "../kernel/support.ts";

export const running: TestDaemon[] = [];
export const clients: Client[] = [];

/** Stops every daemon and client of the test; call it in `afterEach`. */
export async function cleanup(): Promise<void> {
  for (const client of clients.splice(0)) client.close();
  // A restarted daemon still owns the original daemon's SQLite files until both have stopped.
  const daemons = running.splice(0);
  for (const test of daemons) await test.stop();
  for (const test of daemons) removeDir(test);
}

/** A daemon with the fake hosts (unless `overrides` says otherwise) and its kernel. */
export async function started(
  overrides: Partial<DaemonOptions> = {},
  reuse?: TestDaemon,
): Promise<{ test: TestDaemon; kernel: KernelContext }> {
  let kernel: KernelContext | undefined;
  const capture: Feature = {
    install(k) {
      kernel = k;
    },
  };
  const test = await testDaemon({ ...overrides, features: [...(overrides.features ?? []), capture] }, reuse);
  running.push(test);
  if (kernel === undefined) throw new Error("the kernel was not captured");
  return { test, kernel };
}

export function client(test: TestDaemon, name?: string): Client {
  const created = wsClient(test.daemon, name === undefined ? {} : { name });
  clients.push(created);
  return created;
}

/** The ids of the daemon's workspaces, in order. */
export async function workspaceIds(client: Client): Promise<string[]> {
  return (await client.call("workspaces.list", {})).workspaces.map((workspace) => workspace.id);
}

/** A pi session entry of a message. */
export function messageEntry(
  id: string,
  parentId: string | null,
  message: Record<string, unknown>,
): Record<string, unknown> {
  return { type: "message", id, parentId, timestamp: new Date(0).toISOString(), message };
}

/** Writes a session file `name` with a header `sessionId` and `entries` into `dir`; answers its path. */
export function writeSession(
  dir: string,
  name: string,
  sessionId: string,
  entries: readonly Record<string, unknown>[],
): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  const header = { type: "session", version: 3, id: sessionId, timestamp: new Date(0).toISOString(), cwd: dir };
  writeFileSync(file, `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  return file;
}
