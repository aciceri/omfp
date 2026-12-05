// What the default flavor tells the agent about long work, through the real workspace and thread hosts.

import { afterEach, expect, test } from "bun:test";
import { type Agents, agents, answer, newThread, prompt } from "../../../daemon/test/agents/support.ts";

const running: Agents[] = [];

afterEach(async () => {
  for (const a of running.splice(0)) await a.cleanup();
});

const flavorInit = (options = "", extra = "") => `import flavor from "@omfp/flavor";
export default (ctx) => {
  ctx.plugin(flavor, { web: false, github: false${options} });
  ${extra}
};`;

async function systemPrompt(files: Record<string, string>, userInit: string) {
  const a = await agents(files, { userInit });
  running.push(a);
  const thread = await newThread(a);
  const system = await answer(a, thread, "system: ", await prompt(a, thread, "system prompt"));
  const first = system.slice("system: ".length).split("\n", 1)[0] ?? "";
  const { sections } = JSON.parse(first) as { sections: { omfp: string; project_context?: string } };
  return sections;
}

// spec: AGT-510
test("the default flavor gives agents a habit for reporting on long tasks", async () => {
  const { omfp: system } = await systemPrompt({}, flavorInit());
  expect(system).toContain("more than a few minutes");
  expect(system).toContain("say up front what will run and give a rough time estimate");
  expect(system).toContain("`job_progress { id, percent?, etaSeconds?, note? }`");
  expect(system).toContain("without waiting to be asked");
  expect(system).toContain("update the estimate when it changes");
  expect(system).toContain("when the long task finishes, notify the user with `agents.notify`");
});

// spec: AGT-510, AGT-511
test("flavor guidance appears before a custom prompt in the user's init file", async () => {
  const { omfp: system } = await systemPrompt(
    {},
    flavorInit("", 'ctx.agents.context({ prompt: "USER-MARK: be brief." });'),
  );
  expect(system).toContain("# Long tasks");
  expect(system).toContain("USER-MARK: be brief.");
  expect(system.indexOf("# Long tasks")).toBeLessThan(system.indexOf("USER-MARK"));
});

// spec: AGT-510, AGT-511, AGT-507
test("flavor guidance preserves a workspace's custom prompt and context files", async () => {
  const { omfp: system, project_context } = await systemPrompt(
    {
      ".omfp/init.ts": `export default (ctx) => ctx.agents.context({
        prompt: "WORKSPACE-MARK: be brief.", agentsFiles: ["../repo/AGENTS.md"]
      });`,
      "repo/AGENTS.md": "REPO-MARK: prefer focused tests.",
    },
    flavorInit("", 'ctx.agents.context({ prompt: "USER-MARK: be brief." });'),
  );
  expect(system).toContain("# Long tasks");
  expect(system).toContain("WORKSPACE-MARK: be brief.");
  expect(system).not.toContain("USER-MARK");
  expect(project_context).toContain("REPO-MARK: prefer focused tests.");
});

// spec: AGT-510
test("`longTasks: false` leaves the flavor's guidance out, not the workspace's custom prompt", async () => {
  const { omfp: system } = await systemPrompt(
    { ".omfp/init.ts": 'export default (ctx) => ctx.agents.context({ prompt: "WORKSPACE-MARK: be brief." });' },
    flavorInit(", longTasks: false"),
  );
  expect(system).not.toContain("# Long tasks");
  expect(system).toContain("WORKSPACE-MARK: be brief.");
});
