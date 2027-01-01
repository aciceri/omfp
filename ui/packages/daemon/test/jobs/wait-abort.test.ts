// `job_wait` aborted before it starts waiting: the thread host's background feature with a fake kernel whose answer
// to `jobs.agent_running` the test holds back until the call was aborted.

import { expect, test } from "bun:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { JobOutput } from "@omfp/protocol";
import { AGENT_JOBS } from "../../src/features/jobs/contract.ts";
import type { ThreadHostContext } from "../../src/pi/feature.ts";
import { backgroundFeature } from "../../src/pi/features/background.ts";

const RUNNING: JobOutput = {
  jobId: "job-1",
  command: "sleep forever",
  state: "running",
  exitCode: null,
  signal: null,
  output: "",
  omittedLines: 0,
};

// spec: AGT-321
test("a job_wait aborted while it asks the kernel for the jobs ends at once, not with the job", async () => {
  const known = Promise.withResolvers<unknown>();
  const host = {
    init: { threadId: "thread-1", workspaceId: "workspace-1" },
    endpoint: {},
    emit: () => {},
    callKernel: (method: string) => (method === AGENT_JOBS ? known.promise : Promise.resolve(RUNNING)),
  } as unknown as ThreadHostContext;
  const tools = new Map<string, ToolDefinition>();
  const pi = {
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    on: () => {},
  } as unknown as ExtensionAPI;
  backgroundFeature.extension?.(pi, host);
  const wait = tools.get("job_wait");
  if (wait === undefined) throw new Error("no job_wait");

  const controller = new AbortController();
  const result = wait.execute("call-1", {}, controller.signal, undefined, undefined as never);
  controller.abort();
  known.resolve({ jobIds: ["job-1"] });
  // Before the fix the call waited for the job (it never ends here) or its 5-minute timeout.
  const { content } = await result;
  const text = content.map((block) => ("text" in block ? block.text : "")).join("");
  expect(text).toStartWith("Wait aborted.");
  expect(text).toContain("Still running: job-1.");
});

// spec: DMN-2145
test("background job ends on an aborted settlement and job notices while stopping do not trigger a new turn", async () => {
  const handlers = new Map<string, (event: unknown) => void>();
  const rpc = new Map<string, (params: unknown) => unknown>();
  const sent: { message: unknown; options: unknown }[] = [];
  let stopping = false;
  const host = {
    init: { threadId: "thread-1", workspaceId: "workspace-1" },
    endpoint: {
      onNotice: () => {},
      handle: (name: string, fn: (params: unknown) => unknown) => rpc.set(name, fn),
    },
    emit: () => {},
    callKernel: () => Promise.resolve(null),
    isStopping: () => stopping,
  } as unknown as ThreadHostContext;
  const pi = {
    registerTool: () => {},
    on: (name: string, fn: (event: unknown) => void) => handlers.set(name, fn),
    sendMessage: (message: unknown, options: unknown) => sent.push({ message, options }),
  } as unknown as ExtensionAPI;
  backgroundFeature.extension?.(pi, host);
  await backgroundFeature.attach?.(host);

  handlers.get("agent_start")?.({});
  rpc.get("thread.background_ended")?.({
    jobId: "job-done",
    command: "echo hi",
    state: "completed",
    exitCode: 0,
    signal: null,
    output: "hi",
    omittedLines: 0,
  });
  expect(sent).toHaveLength(0);

  handlers.get("agent_settled")?.({ aborted: true });
  expect(sent).toHaveLength(1);
  expect(sent[0]?.options).toEqual({ triggerTurn: false });

  stopping = true;
  rpc.get("thread.background_notice")?.({
    jobId: "job-live",
    command: "echo matched line",
    lines: ["matched line"],
    stopped: false,
  });
  expect(sent).toHaveLength(2);
  expect(sent[1]?.options).toEqual({ triggerTurn: false });
});
