// The agent tools that reach the user's windows and the workspace's views: what the windows show (`omfp_windows`), a
// command run in one (`omfp_window_run`), widgets mounted into the views (`omfp_ui_mount`, `omfp_ui_update`,
// `omfp_ui_remove`), and the tools that need a window when none is open.

import { afterEach, expect, test } from "bun:test";
import type { ReportWidgetsParams, WindowRequestFrame } from "@omfp/protocol";
import { viewsTopic } from "@omfp/protocol";
import { until, within } from "../kernel/support.ts";
import type { Calls, ReportedResult } from "./faux-tools.ts";
import { type Agents, agents, callTool, callTools, newThread, prompt } from "./support.ts";

const running: Agents[] = [];

afterEach(async () => {
  for (const a of running.splice(0)) await a.cleanup();
});

async function started(): Promise<Agents> {
  const a = await agents();
  running.push(a);
  return a;
}

/** The window reports that it shows the workspace and `threadId`, focused, with one view and one command. */
async function showsWorkspace(a: Agents, threadId: string): Promise<void> {
  const report: ReportWidgetsParams = {
    workspaceId: a.workspaceId,
    widgets: [],
    window: {
      focused: true,
      activeView: "default",
      defaultView: "default",
      threadId,
      views: [{ id: "default", title: "Default", source: "builtin", widgets: ["omfp:chat"] }],
      commands: [
        {
          id: "deploy.run",
          title: "Deploy",
          source: "workspace_init",
          enabled: true,
          aliases: ["deploy"],
          bindings: [{ keys: "g d", mode: "normal" }],
        },
      ],
    },
  };
  await a.client.call("widgets.report", report);
}

// spec: AGT-349
test("omfp_windows describes the windows showing the workspace as the user sees them", async () => {
  const a = await started();
  const thread = await newThread(a);
  // A window that reported nothing yet shows no workspace.
  const none = await callTool(a, thread, "omfp_windows", {});
  expect(none.text).toStartWith("No omfp window is open:");
  await showsWorkspace(a, thread);
  const described = await callTool(a, thread, "omfp_windows", {});
  expect(described.isError).toBe(false);
  expect(described.text).toBe(
    [
      "1 window(s) show this workspace, the most recently focused first.",
      "",
      `Window ${a.connection} (agents-test), focused: workspace ${a.workspaceId}, thread ${thread}`,
      "Views (switcher order; * the one it shows):",
      '  * default "Default" (builtin, the default view): omfp:chat',
      "Commands added by init files and widgets:",
      '  - deploy.run "Deploy" (workspace_init; aliases deploy; keys g d (normal))',
      "Errors: none.",
    ].join("\n"),
  );
  const one = await callTool(a, thread, "omfp_windows", { windowId: a.connection });
  expect(one.text).toStartWith(`Window ${a.connection} (agents-test), focused`);
});

// spec: AGT-082
test("omfp_window_run runs a command in the focused window and reports its refusal as the tool's error", async () => {
  const a = await started();
  const thread = await newThread(a);
  await showsWorkspace(a, thread);
  const requests: WindowRequestFrame["request"][] = [];
  a.client.onWindowRequest((frame) => {
    requests.push(frame.request);
    const answer =
      frame.request.kind === "run_command" && frame.request.command === "view"
        ? { kind: "ran" as const, command: "view.switch" }
        : { kind: "not_run" as const, reason: "unknown" as const, message: "no command nope" };
    void a.client.call("windows.answer", { requestId: frame.id, answer });
  });
  const [ran, refused] = await callTools(a, thread, [
    { name: "omfp_window_run", args: { command: "view", args: ["default"] } },
    { name: "omfp_window_run", args: { command: "nope" } },
  ]);
  expect(ran?.text).toBe(
    `Window ${a.connection} ran view ["default"] (command view.switch). omfp_windows { "windowId": ${a.connection} } shows what the window shows now.`,
  );
  expect(refused?.isError).toBe(true);
  expect(refused?.text).toContain("no command nope");
  expect(requests).toEqual([
    { kind: "run_command", command: "view", args: ["default"] },
    { kind: "run_command", command: "nope", args: [] },
  ]);
});

// spec: AGT-348, AGT-062
test("omfp_ui_mount, omfp_ui_update and omfp_ui_remove change the workspace's views live", async () => {
  const a = await started();
  const thread = await newThread(a);
  const topic = viewsTopic(a.workspaceId);
  a.client.subscribe(topic);
  const manifest = () => JSON.stringify(a.client.model.views.get(a.workspaceId)?.manifest ?? null);
  const mounted = await callTool(a, thread, "omfp_ui_mount", {
    id: "notes",
    widget: "omfp:chat",
    props: { title: "Notes" },
  });
  expect(mounted.isError).toBe(false);
  expect(mounted.text).toBe('Mounted omfp:chat as "notes" in view "default"; open windows show it now.');
  await until(a.client, "the mounted widget", () => manifest().includes('"instance":"notes"'));
  expect(manifest()).toContain('"title":"Notes"');
  const updated = await callTool(a, thread, "omfp_ui_update", { id: "notes", props: { title: "Todo" } });
  expect(updated.text).toBe('Updated notes (omfp:chat in view "default"); open windows re-render it in place.');
  await until(a.client, "the updated props", () => manifest().includes('"title":"Todo"'));
  const removed = await callTool(a, thread, "omfp_ui_remove", { id: "notes" });
  expect(removed.text).toBe('Removed "notes": took it out of view(s) "default".');
  await until(a.client, "the removed widget", () => !manifest().includes('"instance":"notes"'));
  const missing = await callTool(a, thread, "omfp_ui_remove", { id: "notes" });
  expect(missing.isError).toBe(true);
});

// spec: DMN-1022, DMN-1023
test("omfp_notify and omfp_open_file without an open window are the tool's errors", async () => {
  const a = await started();
  const thread = await newThread(a);
  await showsWorkspace(a, thread);
  // The thread's run waits on a command in the window until the window goes; the calls queued after it run then.
  const asked = Promise.withResolvers<void>();
  a.client.onWindowRequest(() => asked.resolve());
  await prompt(a, thread, JSON.stringify({ calls: [{ name: "omfp_window_run", args: { command: "view.next" } }] }));
  await within("the run request", asked.promise);
  const channel = new BroadcastChannel(`agents-no-window-${thread}`);
  const reported = Promise.withResolvers<ReportedResult[]>();
  channel.onmessage = (event: MessageEvent<ReportedResult[]>) => reported.resolve(event.data);
  const calls: Calls = {
    calls: [
      { name: "omfp_notify", args: { title: "Done", body: "All pass." } },
      { name: "omfp_open_file", args: { path: "src/main.ts" } },
    ],
    broadcast: channel.name,
  };
  await a.client.call("thread.prompt", { threadId: thread, text: JSON.stringify(calls), behavior: "followUp" });
  a.client.close();
  try {
    const [notified, opened] = await within("the results without a window", reported.promise);
    expect(notified).toMatchObject({ name: "omfp_notify", isError: true });
    expect(notified?.text).toContain("no omfp window is open and no device got the push");
    expect(opened).toMatchObject({ name: "omfp_open_file", isError: true });
    expect(opened?.text).toContain("no omfp window shows this thread to open the file in");
  } finally {
    channel.close();
  }
});
