// Tools declared by ctx.agents.tool (DMN-1211, DMN-1213) through the daemon with its real hosts (pi sessions on
// the scripted model of `faux-tools.ts`): the model calls an init file's tool, which answers text and an image after a
// partial result; aborting the turn, or stopping, deleting or archiving its thread, reaches the tool's code; an eval's
// tools leave new sessions when it is replaced; and the built-in names cover a session's tools. Their approvals:
// `test/approvals/declared-tools.test.ts`.

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CallError } from "../../../client/src/index.ts";
import type { ThreadInit } from "../../src/contracts.ts";
import { imageKey } from "../../src/kernel/thread-images.ts";
import type { ThreadHostContext } from "../../src/pi/feature.ts";
import { THREAD_FEATURES } from "../../src/pi/features/index.ts";
import { bindThreadSession, createThreadSession } from "../../src/pi/session.ts";
import { AgentTelemetry } from "../../src/telemetry/agent.ts";
import { BUILTIN_TOOLS } from "../../src/workspace/tools.ts";
import { until, within } from "../kernel/support.ts";
import { type Agents, agents, answer, callTool, prompt, newThread as startThread, stateOf } from "./support.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const INIT = `
import { writeFileSync } from "node:fs";

export default (ctx) => {
  ctx.agents.tool({
    name: "snapshot",
    label: "Snapshot",
    description: "Takes a snapshot of something.",
    parameters: { type: "object", properties: { what: { type: "string" } }, required: ["what"] },
    readOnly: true,
    async run({ what }, call) {
      call.update({ content: [{ type: "text", text: "looking at " + what }] });
      return {
        content: [{ type: "text", text: "snapped " + what }, { type: "image", data: "${PNG}", mimeType: "image/png" }],
        details: { what },
      };
    },
  });
  ctx.agents.tool({
    name: "hang",
    description: "Runs until cancelled.",
    parameters: { type: "object", properties: {} },
    run: (_args, { threadId, signal, update }) => {
      const { promise, reject } = Promise.withResolvers();
      update({ content: [{ type: "text", text: "waiting" }] });
      signal.addEventListener("abort", () => {
        writeFileSync(${JSON.stringify("MARK")} + "-" + threadId, "aborted");
        reject(new Error("stopped"));
      });
      return promise;
    },
  });
};
`;

let a: Agents;
let mark: string;

beforeAll(async () => {
  const marks = mkdtempSync(join(tmpdir(), "omfp-declared-tools-"));
  mark = join(marks, "aborted");
  a = await agents({ ".omfp/init.ts": INIT.replace('"MARK"', JSON.stringify(mark)) });
}, 30_000);

/** The threads the current test created. */
const created: string[] = [];

/**
 * A new thread of the workspace, stopped once the test ends: a running thread restarts once idle whenever the
 * workspace's tools change (DMN-1213), so threads kept running would load pi again in the background at every eval of
 * the next tests, competing with the thread starts those tests wait for.
 */
async function newThread(agents: Agents): Promise<string> {
  const thread = await startThread(agents);
  created.push(thread);
  return thread;
}

afterEach(async () => {
  for (const threadId of created.splice(0)) {
    await a.client.call("thread.stop", { threadId }).catch((error: unknown) => {
      // A test may have deleted it.
      if (
        !(error instanceof CallError && error.failure.kind === "daemon" && error.failure.error.code === "not_found")
      ) {
        throw error;
      }
    });
  }
});

afterAll(async () => {
  await a.cleanup();
  rmSync(join(mark, ".."), { recursive: true, force: true });
});

// spec: DMN-1211, AGT-415
test("the model calls an init file's tool, which answers text and an image after a partial result", async () => {
  const thread = await newThread(a);
  expect(await callTool(a, thread, "snapshot", { what: "the page" })).toEqual({
    name: "snapshot",
    isError: false,
    text: "snapped the page",
  });
  const result = stateOf(a, thread).transcript.findLast(({ message }) => message.role === "toolResult")?.message;
  // The topic carries the image by reference (DMN-1697).
  expect(result?.role === "toolResult" ? result.content : []).toContainEqual({
    type: "image",
    url: expect.stringMatching(new RegExp(`/${thread}/${imageKey("image/png", PNG)}$`)),
    mimeType: "image/png",
  });
  const run = stateOf(a, thread).tools.find((tool) => tool.tool_name === "snapshot");
  expect(run?.partial_result).toMatchObject({ content: [{ type: "text", text: "looking at the page" }] });
  expect(run?.result).toMatchObject({ details: { what: "the page" } });
});

/** Prompts `thread`'s model to call `hang`, until the tool's code runs. */
async function hang(thread: string): Promise<void> {
  await prompt(a, thread, JSON.stringify({ calls: [{ name: "hang", args: {} }] }));
  // Its partial result says the tool's code runs: an abort before would only skip the call.
  await until(a.client, "the hang tool to run", (model) =>
    (model.thread(thread)?.state.tools ?? []).some((tool) => tool.tool_name === "hang" && tool.partial_result !== null),
  );
}

/** Resolves once the `hang` tool of `thread` saw its signal abort. */
async function aborted(thread: string): Promise<void> {
  await within(
    "the tool to see its abort",
    (async () => {
      // The tool's code runs in the workspace host's worker: the file it writes is the only sign, so it is polled.
      while (!existsSync(`${mark}-${thread}`)) await Bun.sleep(20);
    })(),
  );
}

// spec: DMN-1211, AGT-415
test("aborting the turn aborts the running tool's signal", async () => {
  const thread = await newThread(a);
  await hang(thread);
  await a.client.call("thread.abort", { threadId: thread });
  await aborted(thread);
  await until(a.client, "the turn to settle", (model) => model.thread(thread)?.state.settled === true);
});

for (const method of ["thread.stop", "threads.delete", "threads.archive"] as const) {
  // spec: DMN-1211
  test(`${method} aborts the signal of the running tool`, async () => {
    const thread = await newThread(a);
    await hang(thread);
    await a.client.call(method, { threadId: thread });
    await aborted(thread);
  });
}

/**
 * A new thread's session: whether it is offered `tool` (the tools its system messages declare), the result of its call
 * of `tool`, and the thread. One thread for both: each thread starts a pi session, the cost this test is made of.
 */
async function newSession(tool: string) {
  const thread = await newThread(a);
  const system = await answer(a, thread, "system: ", await prompt(a, thread, "system prompt"));
  const { isError, text } = await callTool(a, thread, tool, {});
  return { thread, offered: system.includes(`"name":"${tool}"`), called: { isError, text } };
}

/**
 * Runs `code` as the eval `tools` in `thread`, then stops the thread, which would otherwise restart in the background
 * to load the changed tools (DMN-1213), competing with the sessions the test starts.
 */
async function evaluate(thread: string, code: string): Promise<void> {
  expect(await callTool(a, thread, "omfp_eval", { code, name: "tools" })).toMatchObject({ isError: false });
  await a.client.call("thread.stop", { threadId: thread });
}

// This sequence starts three real sessions. Each answer still has its own five-second limit.
// spec: DMN-1213, AGT-415
test("an eval's tool reaches new sessions until the eval is replaced", async () => {
  await evaluate(
    await newThread(a),
    `ctx.agents.tool({ name: "evaled", description: "From an eval.", parameters: { type: "object" },
      run: () => ({ content: [{ type: "text", text: "from the eval" }] }) }); return "declared";`,
  );
  const declared = await newSession("evaled");
  expect(declared).toMatchObject({ offered: true, called: { isError: false, text: "from the eval" } });

  await evaluate(declared.thread, "return 1;");
  expect(await newSession("evaled")).toMatchObject({ offered: false, called: { isError: true } });
}, 15_000);

// spec: DMN-1212
test("the built-in names cover every tool of a thread's session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omfp-builtin-tools-"));
  const init: ThreadInit = {
    threadId: "t-1",
    workspaceId: "w-1",
    cwd: dir,
    sessionDir: join(dir, "sessions"),
    agentDir: join(dir, "agent"),
    model: { faux: new URL("./faux-tools.ts", import.meta.url).pathname },
    maxDepth: 2,
    codemode: true,
    compaction: { enabled: true },
    retry: { enabled: true },
    queue: { steering: "all", followUp: "one-at-a-time" },
    depth: 0,
    localDir: join(dir, "local"),
  };
  const host: ThreadHostContext = {
    init,
    endpoint: { onNotice() {}, handle() {} } as unknown as ThreadHostContext["endpoint"],
    emit() {},
    callKernel: () => Promise.reject(new Error("no kernel")),
    session: () => session,
    telemetry: new AgentTelemetry(
      init,
      () => undefined,
      () => [],
    ),
  };
  const { session } = await createThreadSession(host, THREAD_FEATURES);
  try {
    await bindThreadSession(session, () => {});
    const unknown = session
      .getAllTools()
      .map((tool) => tool.name)
      .filter((name) => !Object.hasOwn(BUILTIN_TOOLS, name));
    expect(unknown).toEqual([]);
  } finally {
    session.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
