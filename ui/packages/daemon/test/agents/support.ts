/**
 * Helpers of the agent tool tests: the whole daemon with its real hosts (pi sessions on the scripted model of
 * `faux-tools.ts`, cordis workspace hosts) on one workspace folder, a protocol client that is the user's window, and
 * prompts that make the model call tools and report their results.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ThreadState } from "@omfp/core";
import { INDEX_TOPIC, threadTopic } from "@omfp/protocol";
import type { Client } from "../../../client/src/index.ts";
import { removeDir, type TestDaemon, testDaemon, until, client as wsClient } from "../kernel/support.ts";
import type { ReportedResult, ScriptedCall } from "./faux-tools.ts";

const MODEL = { faux: new URL("./faux-tools.ts", import.meta.url).pathname };

/** One test's daemon, window and workspace. */
export interface Agents {
  test: TestDaemon;
  /** The user's window. */
  client: Client;
  workspaceId: string;
  /** The workspace folder. */
  folder: string;
  /** The window's connection number. */
  connection: number;
  cleanup(): Promise<void>;
}

/** Files to write into the workspace folder before the daemon starts, by relative path. */
export type Files = Record<string, string>;

/**
 * Starts a daemon on a new workspace folder holding `files`, serving a web bundle of `webFiles` when given, with the
 * user's init file `userInit` when given.
 */
export async function agents(
  files: Files = {},
  options: { webFiles?: Files; userInit?: string } = {},
): Promise<Agents> {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "omfp-agents-")));
  const write = (root: string, written: Files) => {
    for (const [path, content] of Object.entries(written)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
  };
  write(folder, files);
  // A hidden folder: not one of the workspace's top-level folders.
  const webDir = options.webFiles === undefined ? undefined : join(folder, ".web");
  if (webDir !== undefined) write(webDir, options.webFiles ?? {});
  // Hidden too: the user's config folder.
  const configDir = options.userInit === undefined ? undefined : join(folder, ".config");
  if (configDir !== undefined) write(configDir, { "init.ts": options.userInit ?? "" });
  const test = await testDaemon({
    workspaces: [folder],
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    model: MODEL,
    timing: { deadlineMs: 10_000, heartbeatMs: 1_000, maxRestarts: 3, restartWindowMs: 60_000 },
    ...(webDir === undefined ? {} : { webDir }),
    ...(configDir === undefined ? {} : { configDir, userInit: join(configDir, "init.ts") }),
  });
  const client = wsClient(test.daemon, { name: "agents-test" });
  client.subscribe(INDEX_TOPIC);
  const [workspace] = (await client.call("workspaces.list", {})).workspaces;
  if (workspace === undefined) throw new Error("no workspace");
  const status = client.model.connection;
  if (status.kind !== "connected") throw new Error("the window is not connected");
  return {
    test,
    client,
    workspaceId: workspace.id,
    folder,
    connection: status.hello.connection,
    async cleanup() {
      client.close();
      await test.stop();
      removeDir(test);
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

/** A new thread of the workspace, followed by the window. */
export async function newThread(a: Agents): Promise<string> {
  const thread = await a.client.call("threads.create", { workspace: { id: a.workspaceId } });
  a.client.subscribe(threadTopic(thread.id));
  await until(a.client, `thread ${thread.id}'s snapshot`, (model) => model.thread(thread.id) !== undefined);
  return thread.id;
}

/** The thread's state as the window has it. */
export function stateOf(a: Agents, threadId: string): ThreadState {
  const state = a.client.model.thread(threadId)?.state;
  if (state === undefined) throw new Error(`the window does not follow thread ${threadId}`);
  return state;
}

/**
 * The text of the thread's last assistant message once it settled with one starting with `prefix`, among the
 * messages after the first `after` (the transcript's length before the prompt it answers); `waitMs` bounds the wait
 * (`until`'s default without it).
 */
export async function answer(
  a: Agents,
  threadId: string,
  prefix: string,
  after: number,
  waitMs?: number,
): Promise<string> {
  let text = "";
  const what = `thread ${threadId}'s answer "${prefix}…"`;
  await until(
    a.client,
    what,
    (model) => {
      const state = model.thread(threadId)?.state;
      const last = state?.transcript.at(-1)?.message;
      if (state?.settled !== true || state.transcript.length <= after + 1) return false;
      if (last?.role !== "assistant" || !Array.isArray(last.content)) return false;
      text = last.content.map((block) => (block.type === "text" ? block.text : "")).join("");
      return text.startsWith(prefix);
    },
    waitMs,
  );
  return text;
}

/** Sends a prompt to the thread; answers the transcript's length before it (for {@link answer}). */
export async function prompt(a: Agents, threadId: string, text: string): Promise<number> {
  const before = stateOf(a, threadId).transcript.length;
  await a.client.call("thread.prompt", { threadId, text });
  return before;
}

/** Has the model call `calls` and waits for their results, at most `waitMs` when given. */
export async function callTools(
  a: Agents,
  threadId: string,
  calls: ScriptedCall[],
  waitMs?: number,
): Promise<ReportedResult[]> {
  const before = await prompt(a, threadId, JSON.stringify({ calls }));
  const text = await answer(a, threadId, "results: ", before, waitMs);
  return JSON.parse(text.slice("results: ".length)) as ReportedResult[];
}

/** Has the model call one tool and waits for its result, at most `waitMs` when given. */
export async function callTool(
  a: Agents,
  threadId: string,
  name: string,
  args: ScriptedCall["args"],
  waitMs?: number,
): Promise<ReportedResult> {
  const [result] = await callTools(a, threadId, [{ name, args }], waitMs);
  if (result === undefined) throw new Error(`no result of ${name}`);
  return result;
}

/** Calls a method outside the typed client's table. */
export function callRaw(a: Agents, method: string, params: unknown): Promise<unknown> {
  return (a.client.call as (method: string, params: unknown) => Promise<unknown>)(method, params);
}
