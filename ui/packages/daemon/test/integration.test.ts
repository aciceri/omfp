// The whole daemon with its real hosts (pi sessions on a scripted model, cordis workspace hosts) on port 0 in a
// temporary directory: an agent's eval defines a workspace method that a protocol client calls right away, next to a
// method of the workspace's `.omfp/init.ts`; an eval stuck in a loop fails without taking the daemon, the other
// threads or the workspace's declarations down.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { threadTopic } from "@omfp/protocol";
import type { Client } from "../../client/src/index.ts";
import {
  RawSocket,
  removeDir,
  resultOf,
  type TestDaemon,
  testDaemon,
  until,
  client as wsClient,
} from "./kernel/support.ts";

const MODEL = { faux: new URL("./fixtures/faux-live.ts", import.meta.url).pathname };

const INIT = `import type { Context } from "@omfp/daemon/workspace";

export default function apply(ctx: Context) {
  ctx.methods.define("greet", (params) => \`hello \${(params as { name: string }).name}\`);
}
`;

const running: TestDaemon[] = [];
const clients: Client[] = [];
const sockets: RawSocket[] = [];
const folders: string[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const client of clients.splice(0)) client.close();
  for (const daemon of running.splice(0)) {
    await daemon.stop();
    removeDir(daemon);
  }
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
// Real hosts: three starts and several model turns, and a stuck loop is noticed only by the heartbeat (400 ms) missing
// its ping's deadline (2 s); together past bun's 5 s on a slow runner.
setDefaultTimeout(20_000);

interface Setup {
  test: TestDaemon;
  client: Client;
  raw: RawSocket;
  workspaceId: string;
}

/** A daemon with the real hosts on one workspace folder whose `.omfp/init.ts` defines `greet`. */
async function setup(): Promise<Setup> {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "omfp-workspace-")));
  folders.push(folder);
  mkdirSync(join(folder, ".omfp"));
  writeFileSync(join(folder, ".omfp", "init.ts"), INIT);
  const test = await testDaemon({
    workspaces: [folder],
    threadHost: new URL("../src/hosts/thread.ts", import.meta.url),
    workspaceHost: new URL("../src/hosts/workspace.ts", import.meta.url),
    model: MODEL,
    // Short deadlines keep the stuck-loop cases quick; the eval's synchronous timeout is half the deadline.
    timing: { deadlineMs: 2_000, heartbeatMs: 400, maxRestarts: 3, restartWindowMs: 60_000 },
  });
  running.push(test);
  const client = wsClient(test.daemon);
  clients.push(client);
  const raw = await RawSocket.ready(test.daemon);
  sockets.push(raw);
  const [workspace] = (await client.call("workspaces.list", {})).workspaces;
  if (workspace === undefined) throw new Error("no workspace");
  return { test, client, raw, workspaceId: workspace.id };
}

/** Sends `prompt` in a new thread and waits until the thread settled with the model's final answer. */
async function ask(s: Setup, prompt: string): Promise<string> {
  const thread = await s.client.call("threads.create", { workspace: { id: s.workspaceId }, prompt });
  s.client.subscribe(threadTopic(thread.id));
  let answer = "";
  await until(s.client, `the answer to "${prompt}"`, (model) => {
    const state = model.thread(thread.id)?.state;
    const last = state?.transcript.at(-1)?.message;
    if (state?.settled !== true || last?.role !== "assistant") return false;
    answer = (last.content ?? [])
      .map((block) => ("text" in block && typeof block.text === "string" ? block.text : ""))
      .join("");
    return /^(result|failed|you said)/.test(answer);
  });
  return answer;
}

async function call(s: Setup, method: string, params: unknown = {}): Promise<unknown> {
  return resultOf(await s.raw.request("workspace.call", { workspaceId: s.workspaceId, method, params }));
}

async function callError(s: Setup, method: string): Promise<string> {
  const response = await s.raw.request("workspace.call", { workspaceId: s.workspaceId, method, params: {} });
  if (response.ok) throw new Error(`${method} answered ${JSON.stringify(response.result)}`);
  return response.error.code;
}

test("an agent's eval defines a method a client calls right away, beside init.ts's", async () => {
  const s = await setup();
  expect(await call(s, "greet", { name: "omfp" })).toBe("hello omfp");
  expect(await ask(s, "define")).toBe('result: "defined"');
  expect(await call(s, "ci.status")).toEqual({ ok: true });
});

test("a synchronous loop in an eval fails the eval, and the workspace keeps its methods", async () => {
  const s = await setup();
  await ask(s, "define");
  const answer = await ask(s, "spin");
  expect(answer).toStartWith("failed:");
  expect(answer).toContain("timed out");
  expect(await call(s, "ci.status")).toEqual({ ok: true });
  expect(await ask(s, "still there?")).toBe("you said still there?");
});

test("a loop after an await restarts the workspace host: init.ts comes back, evals are gone", async () => {
  const s = await setup();
  await ask(s, "define");
  expect(await call(s, "ci.status")).toEqual({ ok: true });
  expect(await ask(s, "spin later")).toStartWith("failed:");
  expect(await call(s, "greet", { name: "again" })).toBe("hello again");
  expect(await callError(s, "ci.status")).toBe("not_found");
  expect(await ask(s, "and now?")).toBe("you said and now?");
});
