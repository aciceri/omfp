// A thread's tool list in real thread hosts (pi sessions on the scripted model of `faux-tools.ts`): the model is given
// exactly the listed tools, nothing at all with `[]` (and no prompt about tools, skills, context files or omfp), a tool
// outside the list cannot be called, and a prompt job's thread gets its job's list.

import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { jobsTopic, threadTopic } from "@omfp/protocol";
import { NO_TOOLS_PROMPT } from "../../src/pi/session.ts";
import { THREAD_TOOL_NAMES } from "../../src/pi/tool-names.ts";
import { until } from "../kernel/support.ts";
import { type Agents, agents, answer, callTool, prompt } from "./support.ts";

const running: Agents[] = [];

afterEach(async () => {
  for (const a of running.splice(0)) await a.cleanup();
});

/** How long an answer and a test may take: the workspace host loads its init file first. */
const ANSWER_MS = 30_000;
const TEST_MS = 60_000;

const INIT = `
export default (ctx) => {
  ctx.agents.tool({
    name: "snapshot",
    description: "Takes a snapshot.",
    parameters: { type: "object", properties: {} },
    run: async () => ({ content: [{ type: "text", text: "snapped" }] }),
  });
  ctx.jobs.define("digest", { prompt: { text: "tools", tools: [] } });
};
`;

const FILES = {
  "AGENTS.md": "ROOT RULES of the workspace\n",
  "repo/AGENTS.md": "REPO RULES of a top-level folder\n",
  ".omfp/init.ts": INIT,
};

async function started(): Promise<Agents> {
  const a = await agents(FILES);
  running.push(a);
  return a;
}

/** A new thread of the workspace with `tools`, followed by the window. */
async function threadWith(a: Agents, tools: string[] | null): Promise<string> {
  const thread = await a.client.call("threads.create", { workspace: { id: a.workspaceId }, tools });
  a.client.subscribe(threadTopic(thread.id));
  await until(a.client, `thread ${thread.id}'s snapshot`, (model) => model.thread(thread.id) !== undefined);
  return thread.id;
}

/** The sorted names of the tools the model is given in `thread`. */
async function toolsOf(a: Agents, thread: string): Promise<string[]> {
  const text = await answer(a, thread, "tools: ", await prompt(a, thread, "tools"), ANSWER_MS);
  return JSON.parse(text.slice("tools: ".length)) as string[];
}

/** The system prompt the model is given in `thread`. */
async function systemOf(a: Agents, thread: string): Promise<string> {
  return await answer(a, thread, "system: ", await prompt(a, thread, "system prompt"), ANSWER_MS);
}

// spec: AGT-500
test(
  "a thread with a list is given exactly its tools, the workspace's declared ones included; others cannot be called",
  async () => {
    const a = await started();
    const listed = await threadWith(a, ["read", "omfp_call", "snapshot"]);
    expect(await toolsOf(a, listed)).toEqual(["omfp_call", "read", "snapshot"]);
    const refused = await callTool(a, listed, "bash", { command: "touch pwned" }, ANSWER_MS);
    expect(refused.isError).toBe(true);
    expect(existsSync(join(a.folder, "pwned"))).toBe(false);
    expect((await callTool(a, listed, "snapshot", {}, ANSWER_MS)).text).toBe("snapped");
  },
  TEST_MS,
);

// spec: AGT-500
test(
  "codemode discovery only lists tools on the thread's allowlist",
  async () => {
    const a = await started();
    const listed = await threadWith(a, ["codemode", "read"]);
    const code = 'return await api("read");';
    const allowed = await callTool(a, listed, "codemode", { code }, ANSWER_MS);
    expect(allowed.text).toStartWith("Script completed");
    expect(allowed.text).toContain("read(");
    const blocked = await callTool(a, listed, "codemode", { code: 'return await api("Snapshot");' }, ANSWER_MS);
    expect(blocked.text).not.toContain("snapshot(");
    const executeSnapshot = { code: "return await tools.snapshot({});" };
    const execution = await callTool(a, listed, "codemode", executeSnapshot, ANSWER_MS);
    expect(execution.text).toStartWith("Script failed");
    expect(execution.text).toContain("snapshot");
    // Run the same script in a thread allowed to call the tool to rule out syntax or dispatch failures.
    const withSnapshot = await threadWith(a, ["codemode", "snapshot"]);
    const executed = await callTool(a, withSnapshot, "codemode", executeSnapshot, ANSWER_MS);
    expect(executed.text).toStartWith("Script completed");
    expect(executed.text).toContain("snapped");
  },
  TEST_MS,
);

// spec: AGT-500
test(
  "every tool a thread without a list is given is a name a list may take",
  async () => {
    const a = await started();
    const all = await toolsOf(a, await threadWith(a, null));
    expect(all).toContain("bash");
    expect(all).toContain("omfp_call");
    expect(all.filter((name) => !THREAD_TOOL_NAMES.includes(name))).toEqual(["snapshot"]);
  },
  TEST_MS,
);

// spec: AGT-501
test(
  "an empty list gives the model no tool, a prompt saying so, and no skills, context files or omfp conventions",
  async () => {
    const a = await started();
    const bare = await threadWith(a, []);
    expect(await toolsOf(a, bare)).toEqual([]);
    const system = await systemOf(a, bare);
    expect(system).toContain(NO_TOOLS_PROMPT);
    for (const absent of [
      "coding assistant",
      "ROOT RULES",
      "REPO RULES",
      "omfp_call",
      "# omfp workspace",
      "<project_context>",
    ]) {
      expect(system).not.toContain(absent);
    }
    const refused = await callTool(a, bare, "bash", { command: "touch pwned" }, ANSWER_MS);
    expect(refused.isError).toBe(true);
    expect(existsSync(join(a.folder, "pwned"))).toBe(false);
    // Nor through a script: `codemode` is not there either.
    expect((await callTool(a, bare, "codemode", { code: "return 1" }, ANSWER_MS)).isError).toBe(true);
  },
  TEST_MS,
);

// spec: AGT-502
test(
  "a list keeps the context files, and is told of omfp only with omfp_call and of agent kinds only with task",
  async () => {
    const a = await started();
    const reader = await systemOf(a, await threadWith(a, ["read"]));
    expect(reader).toContain("ROOT RULES");
    expect(reader).not.toContain("REPO RULES");
    expect(reader).not.toContain("# omfp control");
    expect(reader).not.toContain("<subagent-kinds>");
    const driver = await systemOf(a, await threadWith(a, ["omfp_call", "task"]));
    expect(driver).toContain("# omfp control");
    expect(driver).toContain("<subagent-kinds>");
  },
  TEST_MS,
);

// spec: DMN-1320
test(
  "a prompt job's tools are the list of the thread its run creates",
  async () => {
    const a = await started();
    a.client.subscribe(jobsTopic(a.workspaceId));
    await until(
      a.client,
      "the declared job",
      (model) => model.workspaceJobs.get(a.workspaceId)?.state.jobs.some((job) => job.name === "digest") === true,
      ANSWER_MS,
    );
    const run = await a.client.call("jobs.run", { workspaceId: a.workspaceId, job: "digest" });
    const threadId = run.threadId ?? "";
    expect((await a.client.call("threads.list", {})).threads.find((t) => t.id === threadId)?.tools).toEqual([]);
    a.client.subscribe(threadTopic(threadId));
    const text = await answer(a, threadId, "tools: ", 0, ANSWER_MS);
    expect(text).toBe("tools: []");
  },
  TEST_MS,
);

// spec: AGT-500
test(
  "init files may create threads with a list while their host starts, without waiting for that host",
  async () => {
    const init = `
export default async (ctx) => {
  const workspace = { id: ctx.omfp.workspaceId };
  await ctx.call("threads.create", { workspace, title: "made at init", tools: [] });
  await ctx.call("threads.create", { workspace, title: "made at init with read", tools: ["read", "mcp__docs__search"] });
};
`;
    const a = await agents({ ".omfp/init.ts": init });
    running.push(a);
    // Well within the host's 10 s start deadline: a call waiting for its own host would only end with that deadline.
    const titled = (title: string) => (model: Parameters<Parameters<typeof until>[2]>[0]) =>
      [...model.index.threads.values()].some((thread) => thread.title === title);
    await until(a.client, "the thread with no tools", titled("made at init"), 5_000);
    await until(a.client, "the thread with a list", titled("made at init with read"), 5_000);
    const threads = [...a.client.model.index.threads.values()];
    expect(threads.find((thread) => thread.title === "made at init")?.tools).toEqual([]);
    expect(threads.find((thread) => thread.title === "made at init with read")?.tools).toEqual([
      "read",
      "mcp__docs__search",
    ]);
  },
  TEST_MS,
);
