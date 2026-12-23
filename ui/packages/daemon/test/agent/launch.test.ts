// Scope belongs to the kernel, optional Pi settings belong to its adapter (DMN-1727).
import { expect, test } from "bun:test";
import { piLaunch } from "../../src/pi/launch.ts";

const scope = {
  threadId: "t",
  workspaceId: "w",
  sessionDir: "/sessions/t",
  cwd: "/project",
  depth: 1,
  initDeadlineAt: 362,
};
const config = { model: { provider: "p", id: "m" }, agentDir: "/service/pi" };

// spec: DMN-1727
test("plugins cannot change the worker's scope or account by adding Pi startup fields", () => {
  const tools: string[] = [];
  const child = { name: "reader", prompt: "check", tools: ["read"] };
  const parts = {
    localDir: "/sessions/root/local",
    agent: child,
    threadId: "another",
    cwd: "/",
    agentDir: "/wrong",
    tools: ["bash"],
    model: { id: "other", provider: "other" },
  };
  const init = piLaunch(config, scope, undefined, tools, parts);
  tools.push("bash");
  child.tools.push("bash");
  expect(init).toMatchObject({
    ...scope,
    ...config,
    tools: [],
    agent: { ...child, tools: ["read"] },
    localDir: parts.localDir,
  });
  expect(piLaunch(config, scope, { maxDepth: 12 }, null, {})).toMatchObject({
    maxDepth: 12,
    localDir: "/sessions/t/local",
  });
  expect(piLaunch(config, scope, undefined, null, {})).not.toHaveProperty("tools");
});
