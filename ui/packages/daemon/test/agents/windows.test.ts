// The methods an agent reaches the user's windows and the workspace's views with, through `omfp_call`: what the
// windows show (`windows.list`, `windows.state`), a command run in one (`windows.run`), widgets mounted into the views
// (`views.mount`, `views.mount_update`, `views.unmount`), and the methods that need a window when none is open.

import { afterEach, expect, test } from "bun:test";
import type { JsonObject } from "@earendil-works/pi-ai";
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

// spec: PRT-123
test("windows.list and windows.state tell an agent what the windows showing the workspace show", async () => {
  const a = await started();
  const thread = await newThread(a);
  const list = { method: "windows.list", params: { workspaceId: a.workspaceId } };
  // A window that reported nothing yet shows no workspace.
  const none = await callTool(a, thread, "omfp_call", list);
  expect(JSON.parse(none.text)).toEqual({ windows: [] });
  await showsWorkspace(a, thread);
  const listed = await callTool(a, thread, "omfp_call", list);
  expect(JSON.parse(listed.text).windows).toMatchObject([
    { windowId: a.connection, client: "agents-test", workspaceId: a.workspaceId, threadId: thread, focused: true },
  ]);
  const state = await callTool(a, thread, "omfp_call", { method: "windows.state", params: { windowId: a.connection } });
  expect(JSON.parse(state.text)).toMatchObject({
    windowId: a.connection,
    activeView: "default",
    views: [{ id: "default", source: "builtin", widgets: ["omfp:chat"] }],
    commands: [{ id: "deploy.run", aliases: ["deploy"], bindings: [{ keys: "g d", mode: "normal" }] }],
    fileErrors: [],
  });
});

// spec: AGT-409, DMN-206
test("windows.run runs a command in the focused window of the agent's workspace; a refusal is the call's error", async () => {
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
    { name: "omfp_call", args: { method: "windows.run", params: { command: "view", args: ["default"] } } },
    { name: "omfp_call", args: { method: "windows.run", params: { command: "nope" } } },
  ]);
  expect(JSON.parse(ran?.text ?? "")).toEqual({ windowId: a.connection, command: "view.switch" });
  expect(refused?.isError).toBe(true);
  expect(refused?.text).toStartWith("not_found: ");
  expect(refused?.text).toContain("no command nope");
  expect(requests).toEqual([
    { kind: "run_command", command: "view", args: ["default"] },
    { kind: "run_command", command: "nope", args: [] },
  ]);
});

// spec: AGT-409, AGT-062
test("views.mount, views.mount_update and views.unmount change the agent's workspace's views live", async () => {
  const a = await started();
  const thread = await newThread(a);
  const topic = viewsTopic(a.workspaceId);
  a.client.subscribe(topic);
  const manifest = () => JSON.stringify(a.client.model.views.get(a.workspaceId)?.manifest ?? null);
  const mount = (method: string, params: JsonObject) => callTool(a, thread, "omfp_call", { method, params });
  const mounted = await mount("views.mount", { id: "notes", widget: "omfp:chat", props: { title: "Notes" } });
  expect(mounted.isError).toBe(false);
  expect(JSON.parse(mounted.text)).toMatchObject({ id: "notes", reference: "omfp:chat", view: "default" });
  await until(a.client, "the mounted widget", () => manifest().includes('"instance":"notes"'));
  expect(manifest()).toContain('"title":"Notes"');
  const updated = await mount("views.mount_update", { id: "notes", props: { title: "Todo" } });
  expect(JSON.parse(updated.text)).toMatchObject({ id: "notes", reference: "omfp:chat" });
  await until(a.client, "the updated props", () => manifest().includes('"title":"Todo"'));
  const removed = await mount("views.unmount", { id: "notes" });
  expect(JSON.parse(removed.text)).toEqual({ panel: false, views: ["default"], removedViews: [] });
  await until(a.client, "the removed widget", () => !manifest().includes('"instance":"notes"'));
  const missing = await mount("views.unmount", { id: "notes" });
  expect(missing.isError).toBe(true);
});

// spec: DMN-1022, DMN-1023
test("agents.notify and agents.open_file without an open window are the call's errors", async () => {
  const a = await started();
  const thread = await newThread(a);
  await showsWorkspace(a, thread);
  // The thread's run waits on a command in the window until the window goes; the calls queued after it run then.
  const asked = Promise.withResolvers<void>();
  a.client.onWindowRequest(() => asked.resolve());
  const next = { name: "omfp_call", args: { method: "windows.run", params: { command: "view.next" } } };
  await prompt(a, thread, JSON.stringify({ calls: [next] }));
  await within("the run request", asked.promise);
  const channel = new BroadcastChannel(`agents-no-window-${thread}`);
  const reported = Promise.withResolvers<ReportedResult[]>();
  channel.onmessage = (event: MessageEvent<ReportedResult[]>) => reported.resolve(event.data);
  const calls: Calls = {
    calls: [
      { name: "omfp_call", args: { method: "agents.notify", params: { title: "Done", body: "All pass." } } },
      { name: "omfp_call", args: { method: "agents.open_file", params: { path: "src/main.ts" } } },
    ],
    broadcast: channel.name,
  };
  await a.client.call("thread.prompt", { threadId: thread, text: JSON.stringify(calls), behavior: "followUp" });
  a.client.close();
  try {
    const [notified, opened] = await within("the results without a window", reported.promise);
    expect(notified?.isError).toBe(true);
    expect(notified?.text).toContain("no omfp window is open and no device got the push");
    expect(opened?.isError).toBe(true);
    expect(opened?.text).toContain("no omfp window shows this thread to open the file in");
  } finally {
    channel.close();
  }
});
