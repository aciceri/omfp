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
