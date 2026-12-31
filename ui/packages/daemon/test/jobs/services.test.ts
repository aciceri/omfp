// Named background jobs, readiness, notified lines and `job://`, through the whole daemon with the real thread host on
// a scripted model (`faux-services.ts`): `job_start { ready }` returns once a line matches or a port accepts, and fails
// with the job's output when it ends or times out first (killed then); a name is unique among the thread's running
// jobs and names the job for `jobs.kill` and `job_wait`; lines matching `notify` reach the agent as they come, until
// too many come; `read job://` reads and lists the thread's jobs, which the other tools refuse.

import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { isObject, type ThreadState } from "@omfp/core";
import { INDEX_TOPIC, threadTopic } from "@omfp/protocol";
import type { Client } from "../../../client/src/index.ts";
import { DEFAULT_PATTERN_TIMEOUT_MS } from "../../src/features/jobs/contract.ts";
import { client as wsClient } from "../kernel/support.ts";
import { jobsDaemon, REAL_HOST_TIMING, stopDaemons, untilHosted } from "./support.ts";

const MODEL = { faux: new URL("./faux-services.ts", import.meta.url).pathname };
const PI_ENV = ["PI_CODING_AGENT_DIR", "PI_OFFLINE"] as const;
const saved = new Map<string, string | undefined>();
const clients: Client[] = [];

beforeEach(() => {
  for (const name of PI_ENV) saved.set(name, process.env[name]);
  process.env.PI_OFFLINE = "1";
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await stopDaemons();
  for (const name of PI_ENV) {
    const value = saved.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
// Real thread hosts (a cold Worker importing pi) and several model turns each.
setDefaultTimeout(30_000);

/** A daemon on the scripted model and a thread running `prompt`, followed by a client. */
async function run(prompt: string, { tools, patternMs }: { tools?: string[]; patternMs?: number } = {}) {
  const daemon = await jobsDaemon({
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    ...(patternMs === undefined ? {} : { workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url) }),
    model: MODEL,
    timing: REAL_HOST_TIMING,
  });
  process.env.PI_CODING_AGENT_DIR = join(daemon.test.dataDir, "pi-agent");
  const c = wsClient(daemon.test.daemon, { name: "services-test" });
  clients.push(c);
  const workspaceId = daemon.workspaceIds[0] ?? "";
  if (patternMs !== undefined) {
    await daemon.k.workspaces.require(workspaceId).eval({
      code: `ctx.settings({ agents: { jobs: { patternTimeoutMs: ${patternMs} } } });`,
      name: "pattern-deadline",
    });
  }
  const thread = await c.call("threads.create", {
    workspace: { id: workspaceId },
    prompt,
    ...(tools === undefined ? {} : { tools }),
  });
  c.subscribe(threadTopic(thread.id));
  return { c, folder: daemon.test.workspaces[0] ?? "", threadId: thread.id };
}

// spec: AGT-326
test("an allowlisted job_progress is available directly and through codemode", async () => {
  const { c, threadId } = await run("progress", { tools: ["job_start", "job_progress", "codemode"] });
  c.subscribe(INDEX_TOPIC);
  const state = () => c.model.thread(threadId)?.state;
  await untilHosted(c, "the agent reporting progress", () => replies(state()).includes("reported"));
  expect(toolResult(state(), "call_2")).toMatchObject({
    isError: false,
    text: expect.stringContaining("Reported progress"),
  });
  expect(toolResult(state(), "call_3")).toMatchObject({
    isError: false,
    text: expect.stringContaining("Reported progress"),
  });
  await untilHosted(
    c,
    "the report on the index",
    (model) => model.index.threads.get(threadId)?.agentJobs?.[0]?.progress?.percent === 50,
  );
  expect(c.model.index.threads.get(threadId)?.agentJobs?.[0]?.progress).toEqual({ percent: 50 });
});

/** The assistant's replies of `state`, in order. */
function replies(state: ThreadState | undefined): string[] {
  return (state?.transcript ?? []).flatMap(({ message }) =>
    message.role === "assistant"
      ? [
          (message.content ?? [])
            .map((block) => ("text" in block && typeof block.text === "string" ? block.text : ""))
            .join(""),
        ]
      : [],
  );
}

/** The text of tool call `toolCallId`'s result, and whether it failed. */
function toolResult(state: ThreadState | undefined, toolCallId: string): { text: string; isError: boolean } {
  const message = state?.transcript.find(
    (entry) => entry.message.role === "toolResult" && entry.message.toolCallId === toolCallId,
  )?.message;
  if (message?.role !== "toolResult") return { text: "", isError: false };
  const text = (message.content ?? []).map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
  return { text, isError: message.isError === true };
}

/** The `details.notice` of each `omfp_job` message of `state` that notified lines. */
function notices(state: ThreadState | undefined): { lines: string[]; stopped: boolean }[] {
  return (state?.transcript ?? []).flatMap(({ message }) => {
    if (message.role !== "custom" || message.customType !== "omfp_job" || !isObject(message.details)) return [];
    const notice = message.details.notice;
    return isObject(notice) ? [notice as { lines: string[]; stopped: boolean }] : [];
  });
}

/** Waits until the thread's agent said something starting with `prefix`; answers that reply. */
async function untilReply(c: Client, threadId: string, prefix: string): Promise<string> {
  await untilHosted(c, `a reply starting ${prefix}`, (model) =>
    replies(model.thread(threadId)?.state).some((said) => said.startsWith(prefix)),
  );
  return replies(c.model.thread(threadId)?.state).find((said) => said.startsWith(prefix)) ?? "";
}

// spec: AGT-460
test("job_start with ready.log returns once a line matches; the job keeps running under its name", async () => {
  const { c, threadId } = await run("ready log");
  const done = await untilReply(c, threadId, "done:");
  expect(done).toMatch(/^done: Background job \S+ \(web\) is ready \(its output matched: server ready on 8080\)\./);
  const state = c.model.thread(threadId)?.state;
  expect(state?.tools.find((run) => run.tool_name === "job_start")?.background).toMatchObject({ state: "running" });
  c.subscribe(INDEX_TOPIC);
  await untilHosted(c, "the job on the thread's summary", (model) =>
    (model.index.threads.get(threadId)?.agentJobs ?? []).some((job) => job.name === "web" && job.state === "running"),
  );
});

// spec: AGT-460
test("job_start with ready.port returns once the port accepts", async () => {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  const { c, threadId } = await run(`ready port ${port}`);
  const done = await untilReply(c, threadId, "done:");
  expect(done).toMatch(new RegExp(`^done: Background job \\S+ is ready \\(port ${port} accepts\\)\\.`));
});

// spec: AGT-461
test("a job not ready in time is killed and job_start fails with its output; one that ends first fails too", async () => {
  const timedOut = await run("ready timeout");
  const late = await untilReply(timedOut.c, timedOut.threadId, "done:");
  expect(late).toContain("was not ready after");
  expect(late).toContain("and was killed.");
  expect(late).toContain("still-starting");
  expect(late).toEndWith("[error]");
  // Its end came with the failure: no message reports it again.
  const state = timedOut.c.model.thread(timedOut.threadId)?.state;
  expect(state?.transcript.some(({ message }) => message.role === "custom")).toBe(false);

  const ended = await run("ready ended");
  const early = await untilReply(ended.c, ended.threadId, "done:");
  expect(early).toContain("ended before it was ready");
  expect(early).toContain("exited with code 2");
  expect(early).toContain("oops");
  expect(early).toEndWith("[error]");
});

// spec: AGT-463
test("a name is unique among the running jobs of a thread and names its job for jobs.kill and job_wait", async () => {
  const { c, threadId } = await run("names");
  const said = await untilReply(c, threadId, "names:");
  expect(said).toMatch(/second=a job named `srv` is already running \(\S+\): kill it first/);
  expect(said).toMatch(/wait=Background job \S+ \(srv\) was killed: /);
});

// spec: AGT-462
test("lines matching notify reach the agent while the job runs, before its end", async () => {
  const { c, folder, threadId } = await run("notify");
  await untilHosted(c, "the first notice", (model) => notices(model.thread(threadId)?.state).length === 1);
  writeFileSync(join(folder, "go-notify"), "");
  await untilHosted(c, "the job's end", (model) =>
    replies(model.thread(threadId)?.state).some((said) => said.includes("exited with code 0")),
  );
  const state = c.model.thread(threadId)?.state;
  expect(notices(state).map((notice) => notice.lines)).toEqual([["PING one"], ["PING two"]]);
  const heard = replies(state).filter((said) => said.startsWith("heard:"));
  expect(heard[0]).toMatch(/^heard: Background job \S+ \(pinger\) printed: \| PING one$/);
  expect(heard[1]).toMatch(/^heard: Background job \S+ \(pinger\) printed: \| PING two$/);
  expect(heard[2]).toMatch(/^heard: Background job \S+ \(pinger\) exited with code 0/);
});

// spec: AGT-462
test("too many matching lines stop a job's notices, its last notice saying so", async () => {
  const { c, folder, threadId } = await run("flood");
  await untilHosted(c, "the last notice", (model) =>
    notices(model.thread(threadId)?.state).some((notice) => notice.stopped),
  );
  writeFileSync(join(folder, "go-flood"), "");
  await untilHosted(c, "the job's end", (model) =>
    replies(model.thread(threadId)?.state).some((said) => said.includes("exited with code 0")),
  );
  const state = c.model.thread(threadId)?.state;
  const all = notices(state);
  // Ten lines, then the eleventh with the word that no more come.
  expect(all.flatMap((notice) => notice.lines)).toEqual(Array.from({ length: 11 }, (_, at) => `HIT ${at + 1}`));
  expect(all.map((notice) => notice.stopped)).toEqual([...Array(all.length - 1).fill(false), true]);
  expect(replies(state).some((said) => said.includes("Too many lines matched"))).toBe(true);
});

// The engine can finish backtracking near the default deadline. Configure a much shorter one through the workspace.
// spec: AGT-462, DMN-1209
test("a notify pattern too slow on a line is given up, the agent told once; the kernel goes on meanwhile", async () => {
  expect(DEFAULT_PATTERN_TIMEOUT_MS).toBe(250);
  const { c, folder, threadId } = await run("slow notify", { patternMs: 50 });
  await untilHosted(c, "the last notice", (model) =>
    notices(model.thread(threadId)?.state).some((notice) => notice.stopped),
  );
  writeFileSync(join(folder, "go-slow"), "");
  await untilHosted(c, "the job's end", (model) =>
    replies(model.thread(threadId)?.state).some((said) => said.includes("exited with code 0")),
  );
  const all = notices(c.model.thread(threadId)?.state) as { lines: string[]; stopped: boolean; slowMs?: number }[];
  // The line before the slow one was told; the line after it was not matched.
  expect(all.flatMap((notice) => notice.lines)).toEqual(["aaa"]);
  expect(all.at(-1)).toMatchObject({ stopped: true, slowMs: 50 });
  expect(all.filter((notice) => notice.stopped)).toHaveLength(1);
  const said = replies(c.model.thread(threadId)?.state);
  expect(said.some((reply) => reply.includes("Matching notify took over 50 ms on one line"))).toBe(true);
});

// spec: AGT-460, DMN-1209
test("a ready.log pattern too slow on a line ends the wait saying so; the job keeps running", async () => {
  const { c, threadId } = await run("slow ready", { patternMs: 50 });
  const done = await untilReply(c, threadId, "done:");
  expect(done).toMatch(/^done: Background job \S+: its ready\.log took over 50 ms on one line of its output/);
  expect(done).toEndWith("[error]");
  const state = c.model.thread(threadId)?.state;
  expect(state?.tools.find((tool) => tool.tool_name === "job_start")?.background).toMatchObject({ state: "running" });
});

// spec: AGT-464
// spec: AGT-465
// spec: AGT-466
test("read job:// lists the thread's jobs and reads one by name, paged; other tools refuse it; its end still comes", async () => {
  const { c, folder, threadId } = await run("uri");
  await untilReply(c, threadId, "uri done");
  const state = c.model.thread(threadId)?.state;
  const id = /^job:\/\/(\S+) \(lister\) {2}running {2}echo first/.exec(toolResult(state, "call_2").text)?.[1];
  expect(id).toBeDefined();

  const read = toolResult(state, "call_3");
  expect(read.isError).toBe(false);
  const [header, output] = read.text.split("\n\n");
  expect(header?.split("\n")).toEqual([
    `job://${id} (lister)`,
    expect.stringMatching(/^command: echo first; echo second; echo third; /),
    "state: running",
    expect.stringMatching(/^started: \d{4}-\d\d-\d\dT/),
    expect.stringMatching(/^duration: \d+\.\ds so far$/),
    "output: 3 line(s)",
  ]);
  expect(output).toBe("first\nsecond\nthird");
  expect(toolResult(state, "call_4").text).toBe("first\nsecond\n\n[lines 8-9 of 10; read on with offset 10]");
  for (const call of ["call_5", "call_6"]) {
    expect(toolResult(state, call)).toEqual({
      text: `job://lister is a background job's read-only output: read it with read`,
      isError: true,
    });
  }
  expect(toolResult(state, "call_7")).toMatchObject({ isError: true });
  expect(toolResult(state, "call_7").text).toContain("no job nope");

  // Reading it did not take its end: it still reaches the agent.
  writeFileSync(join(folder, "go-uri"), "");
  await untilReply(c, threadId, `heard: Background job ${id} (lister) exited with code 0`);
});
