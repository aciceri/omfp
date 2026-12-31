// DMN-1797, TST-140. Permission options are a protocol. The order and displayed names are never authority.
import { expect, test } from "bun:test";
import { permission } from "../../src/native/acp-permission.ts";

const once = Object.freeze({ optionId: "yes", kind: "allow_once", name: "No" });
const no = Object.freeze({ optionId: "no", kind: "reject_once", name: "Allow" });
const always = Object.freeze({ optionId: "forever", kind: "allow_always", name: "Yes" });
const tool = Object.freeze({ toolCallId: "tool", kind: "execute", rawInput: { Cwd: "/app", CommandLine: "pwd" } });

function read(toolCall: unknown, options: unknown = [no, always, once]) {
  return permission({ toolCall, options });
}

// spec: DMN-1797, TST-140
test("only distinct one-time option IDs can express the user's decision, even with misleading labels", () => {
  const answer = read(tool);
  expect(answer).toEqual({ yes: "yes", no: "no", message: "Run in /app\npwd" });
  expect(Object.isFrozen(answer)).toBe(true);
  expect(read(tool, [once])?.no).toBeUndefined();
  expect(read(tool, [always, once, no])?.yes).toBe("yes");
  for (const options of [
    null,
    {},
    [],
    [no],
    [always],
    [once, once],
    [once, { ...no, optionId: once.optionId }],
    [once, { ...once, optionId: "other" }],
    [once, no, { ...no, optionId: "other" }],
    [{ ...once, optionId: " " }],
    [{ ...once, kind: "yes" }],
    [once, null],
    [{ ...once, optionId: "x".repeat(257) }],
    Array(33).fill(once),
  ]) {
    expect(read(tool, options)).toBeUndefined();
  }
  expect(read(tool, [{ ...once, optionId: "x".repeat(256) }])?.yes).toHaveLength(256);
});

// spec: DMN-1797, TST-140
test("an interaction, an unknown action or a missing tool ID cannot become consent", () => {
  for (const value of [
    null,
    {},
    { ...tool, toolCallId: " " },
    { ...tool, toolCallId: "interaction_step" },
    { ...tool, toolCallId: "x".repeat(257) },
    { ...tool, kind: "unrecognized" },
  ])
    expect(read(value)).toBeUndefined();
  expect(read({ ...tool, toolCallId: "x".repeat(256) })?.yes).toBe("yes");
});

// spec: DMN-1797, TST-140
test("a confirmation distinguishes a command, a read and an edit, without echoing unrelated tool input", () => {
  const display = (kind: string, rawInput: unknown) => read({ ...tool, kind, rawInput })?.message;
  const raw = { TargetFile: "a.ts", AbsolutePath: "b.ts", CommandLine: "pwd", other: "omit" };
  expect(display("edit", raw)).toBe("Edit a.ts");
  expect(display("read", raw)).toBe("Read b.ts");
  expect(display("execute", raw)).toBe("Run pwd");
  expect(display("execute", { command_line: "true", cwd: "/src" })).toBe("Run in /src\ntrue");
  for (const value of [undefined, {}, "", "  ", 1, "x".repeat(8193)])
    expect(display("execute", { CommandLine: value })).toBeUndefined();
  expect(display("execute", { CommandLine: "x".repeat(8192) })).toBeDefined();
  expect(display("execute", { CommandLine: "pwd", Cwd: "x".repeat(1024) })).toBeDefined();
  expect(display("execute", { CommandLine: "pwd", Cwd: "x".repeat(1025) })).toBeUndefined();
  expect(display("execute", { CommandLine: "pwd", Cwd: 42 })).toBeUndefined();
  expect(display("edit", undefined)).toBeUndefined();
  expect(display("search", raw)).toBeUndefined();
});

// spec: DMN-1814, DMN-1797, TST-140
test("only a connected OMFP call names a registered tool, without disclosing its arguments", () => {
  const raw = { ServerName: "omfp", ToolName: "omfp_call", Arguments: { text: "private" } };
  const call = { toolCallId: "tool", kind: "execute", name: "call_mcp_tool", rawInput: raw };
  const options = [no, once];
  expect(permission({ toolCall: call, options })?.message).toBeUndefined();
  expect(permission({ toolCall: call, options }, false)?.message).toBeUndefined();
  for (const name of ["omfp_catalog", "omfp_call", "omfp_eval"]) {
    const toolCall = { ...call, rawInput: { ...raw, ToolName: name } };
    expect(permission({ toolCall, options }, true)).toEqual({
      yes: "yes",
      no: "no",
      message: `Call ${name} on this workspace's OMFP server`,
    });
  }
  for (const toolCall of [
    { ...call, kind: "read" },
    { ...call, name: "other" },
    { ...call, rawInput: null },
    { ...call, rawInput: { ...raw, ServerName: "other" } },
    { ...call, rawInput: { ...raw, ToolName: "unregistered" } },
  ])
    expect(permission({ toolCall, options }, true)?.message).toBeUndefined();
});
