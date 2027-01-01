// An agent's background jobs, through the whole daemon with the real thread host on a scripted model: `job_start`
// returns at once and its tool run shows the job until it ends; `job_wait` blocks until the job ends; a job that ends
// while the agent is idle wakes it with the job's result.

import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { isObject, type ThreadState } from "@omfp/core";
import { threadTopic } from "@omfp/protocol";
import type { Client } from "../../../client/src/index.ts";
import { client as wsClient } from "../kernel/support.ts";
import { jobsDaemon, REAL_HOST_TIMING, stopDaemons, untilHosted } from "./support.ts";

const MODEL = { faux: new URL("./faux-background.ts", import.meta.url).pathname };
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
// Real thread hosts (a cold Worker importing pi) and several model turns each: past bun's 5 s on a slow runner.
// Their waits use `untilHosted`'s larger guard.
setDefaultTimeout(30_000);

async function setup() {
  const daemon = await jobsDaemon({
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    model: MODEL,
    // A pi session's first start imports pi in its worker: slower than the fake hosts.
    timing: REAL_HOST_TIMING,
  });
  process.env.PI_CODING_AGENT_DIR = join(daemon.test.dataDir, "pi-agent");
  const c = wsClient(daemon.test.daemon, { name: "background-test" });
  clients.push(c);
  return { c, folder: daemon.test.workspaces[0] ?? "", workspaceId: daemon.workspaceIds[0] ?? "" };
}

/** The text of the thread's last assistant message once it settled; `undefined` before. */
function lastAnswer(state: ThreadState | undefined): string | undefined {
  const last = state?.transcript.at(-1)?.message;
  if (state?.settled !== true || last?.role !== "assistant") return undefined;
  return (last.content ?? [])
    .map((block) => ("text" in block && typeof block.text === "string" ? block.text : ""))
    .join("");
}

// spec: AGT-320
// spec: AGT-321
// spec: PRT-351
// spec: AGT-389
test("an agent starts a background job and job_wait returns its result once it ends", async () => {
  const { c, folder, workspaceId } = await setup();
  const thread = await c.call("threads.create", { workspace: { id: workspaceId }, prompt: "wait" });
  c.subscribe(threadTopic(thread.id));
  const state = () => c.model.thread(thread.id)?.state;
  await untilHosted(c, "the agent to wait", () => state()?.tools.some((run) => run.tool_name === "job_wait") === true);
  const started = state()?.tools.find((run) => run.tool_name === "job_start");
  expect(started?.background).toMatchObject({ state: "running" });

  writeFileSync(join(folder, "go-wait"), "");
  await untilHosted(c, "the agent's answer", () => lastAnswer(state())?.startsWith("waited:") === true);
  const answer = lastAnswer(state()) ?? "";
  expect(answer).toContain(`exited with code 0: `);
  expect(answer).toContain("waited-out");
  // Its result names the job's end, which a card rebuilt after a reload reads (AGT-389).
  const waited = state()?.tools.find((run) => run.tool_name === "job_wait")?.result;
  const details = isObject(waited) && isObject(waited.details) ? waited.details : {};
  expect(details.jobs).toEqual([expect.objectContaining({ state: "completed", exitCode: 0, output: "waited-out" })]);
  // The job's end shows on the tool run that started it.
  await untilHosted(
    c,
    "the job's end on its tool run",
    () => state()?.tools.find((run) => run.tool_name === "job_start")?.background?.state === "completed",
  );
  expect(state()?.tools.find((run) => run.tool_name === "job_start")?.background).toMatchObject({
    exit_code: 0,
    output: "waited-out",
  });
});

// spec: AGT-324
test("a job ending while its agent is idle wakes the agent with the job's result", async () => {
  const { c, folder, workspaceId } = await setup();
  const thread = await c.call("threads.create", { workspace: { id: workspaceId }, prompt: "wake" });
  c.subscribe(threadTopic(thread.id));
  const state = () => c.model.thread(thread.id)?.state;
  await untilHosted(c, "the agent to settle after starting the job", () => lastAnswer(state()) === "started");
  const jobId = state()?.tools.find((run) => run.tool_name === "job_start")?.background?.job_id ?? "";
  expect(jobId).not.toBe("");

  writeFileSync(join(folder, "go-wake"), "");
  await untilHosted(c, "the agent to be woken", () => lastAnswer(state())?.startsWith("woken:") === true);
  expect(lastAnswer(state())).toBe(
    `woken: Background job ${jobId} (wake) exited with code 0: ${"while [ ! -e go-wake ]; do sleep 0.02; done; echo late"}`,
  );
});

// spec: PRT-353, AGT-324
test("an agent reads a running job's output and kills it through omfp_call, and hears it was killed", async () => {
  const { c, workspaceId } = await setup();
  const thread = await c.call("threads.create", { workspace: { id: workspaceId }, prompt: "inspect" });
  c.subscribe(threadTopic(thread.id));
  const state = () => c.model.thread(thread.id)?.state;
  await untilHosted(
    c,
    "the agent to hear the job was killed",
    () => lastAnswer(state())?.startsWith("woken:") === true,
  );
  const jobId = state()?.tools.find((run) => run.tool_name === "job_start")?.background?.job_id ?? "";
  expect(lastAnswer(state())).toStartWith(`woken: Background job ${jobId} (inspect) was killed: `);
  const said = state()?.transcript.map((entry) => entry.message);
  const inspected = said?.find(
    (message) => message.role === "assistant" && JSON.stringify(message.content).includes("inspected:"),
  );
  const read = JSON.stringify(inspected?.content);
  expect(read).toContain(`\\"jobId\\": \\"${jobId}\\"`);
  expect(read).toContain('\\"state\\": \\"running\\"');
  expect(state()?.tools.find((run) => run.tool_name === "job_start")?.background?.state).toBe("cancelled");
});

// spec: AGT-327
test("a job that ended before job_wait is handed over by it, and never comes again as a message", async () => {
  const { c, workspaceId } = await setup();
  const thread = await c.call("threads.create", { workspace: { id: workspaceId }, prompt: "fast" });
  c.subscribe(threadTopic(thread.id));
  const state = () => c.model.thread(thread.id)?.state;
  await untilHosted(c, "the agent's answer", () => lastAnswer(state())?.startsWith("waited:") === true);
  expect(lastAnswer(state())).toContain("fast-out");
  // A message held back wrongly would start a turn once the run settled: one more call lets it show.
  await c.call("thread.state", { threadId: thread.id });
  const transcript = state()?.transcript ?? [];
  expect(transcript.filter(({ message }) => message.role === "custom")).toEqual([]);
  expect(lastAnswer(state())).toStartWith("waited:");
});

// spec: AGT-321
test("after a restart of its host, job_wait without ids waits for the thread's jobs still running", async () => {
  const { c, folder, workspaceId } = await setup();
  const thread = await c.call("threads.create", { workspace: { id: workspaceId }, prompt: "later" });
  c.subscribe(threadTopic(thread.id));
  const state = () => c.model.thread(thread.id)?.state;
  await untilHosted(c, "the job to start", () => lastAnswer(state()) === "started");
  await c.call("thread.restart", { threadId: thread.id });
  await c.call("thread.prompt", { threadId: thread.id, text: "collect" });
  await untilHosted(c, "the agent to wait", () =>
    (state()?.tools ?? []).some((run) => run.tool_call_id === "call_collect" && run.status === "running"),
  );
  // Released while `job_wait` may still be asking the kernel for the thread's jobs: every order ends the same way.
  writeFileSync(join(folder, "go-later"), "");
  await untilHosted(c, "the agent's answer", () => lastAnswer(state())?.startsWith("waited:") === true);
  expect(lastAnswer(state())).toContain("later-out");
  // Its end is reported once: a message held back would start a turn once the run settled.
  await c.call("thread.state", { threadId: thread.id });
  expect((state()?.transcript ?? []).filter(({ message }) => message.role === "custom")).toEqual([]);
  expect(lastAnswer(state())).toStartWith("waited:");
});

const PNG = {
  type: "image" as const,
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
};

// spec: DMN-1068, DMN-1251, DMN-2145, AGT-327
test("aborting a Pi turn with a held finished background job returns the steered draft and does not start a new turn", async () => {
  const { c, workspaceId } = await setup();
  const thread = await c.call("threads.create", { workspace: { id: workspaceId }, prompt: "abort-ended" });
  c.subscribe(threadTopic(thread.id));
  const state = () => c.model.thread(thread.id)?.state;
  await untilHosted(
    c,
    "the finished job to be held while the turn blocks in bash",
    () =>
      state()?.tools.find((run) => run.tool_name === "job_start")?.background?.state === "completed" &&
      state()?.tools.some((run) => run.tool_call_id === "call_hold_abort" && run.status === "running") === true,
  );
  await c.call("thread.steer", { threadId: thread.id, text: "keep my steer", images: [PNG] });
  await untilHosted(c, "the steered draft to be queued", () => state()?.queue.steering.join(",") === "keep my steer");

  expect(await c.call("thread.abort", { threadId: thread.id })).toEqual({
    steering: [{ text: "keep my steer", images: [PNG] }],
    followUp: [],
  });
  await untilHosted(c, "the aborted thread to settle idle", () => state()?.settled === true);
  // A round-trip to the host ensures any unwanted turn started on settlement would have surfaced.
  await c.call("thread.state", { threadId: thread.id });
  expect(state()?.settled).toBe(true);
  const transcript = state()?.transcript ?? [];
  // The finished job's output was recorded in the transcript without triggering a `woken:` assistant turn.
  expect(transcript.filter(({ message }) => message.role === "custom")).toHaveLength(1);
  expect(
    transcript.some(
      ({ message }) => message.role === "assistant" && JSON.stringify(message.content).includes("woken:"),
    ),
  ).toBe(false);
  // Because the job's end was recorded (unread cleared) and the host is idle, archiving and new prompts both work.
  await c.call("thread.prompt", { threadId: thread.id, text: "after abort" });
  await untilHosted(c, "a subsequent prompt to start and settle cleanly", () => lastAnswer(state()) === "started");
});
