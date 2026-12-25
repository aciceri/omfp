// The windows' reports (`widgets.report`) and what agents read and ask of them: `windows.list`, `windows.state`,
// `views.errors`, `windows.run` and `windows.check_widget`, answered by a raw window socket.

import { afterEach, expect, test } from "bun:test";
import {
  PROTOCOL_VERSION,
  type ReportWidgetsParams,
  type ServerFrame,
  type WidgetChecked,
  type WidgetReport,
  type WindowList,
} from "@omfp/protocol";
import { RawSocket, resultOf, until, within } from "../kernel/support.ts";
import { call, type ViewsTest, views, viewsTest } from "./support.ts";

const running: ViewsTest[] = [];
const sockets: RawSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const test of running.splice(0)) await test.stop();
});

const WORKSPACE = {
  ".omfp/init.ts": 'export default (ctx) => { ctx.widgets.define("clock", "./clock.tsx"); };\n',
  ".omfp/clock.tsx": "export default () => <span>12:00</span>;\n",
};

/** A window: a raw socket after `system.hello`, with its connection number. */
async function window(t: ViewsTest, client: string): Promise<{ socket: RawSocket; connection: number }> {
  const socket = await RawSocket.open(t.test.daemon.url);
  sockets.push(socket);
  const hello = resultOf(
    await socket.request("system.hello", { token: t.test.daemon.token, protocol: PROTOCOL_VERSION, client }),
  ) as { connection: number };
  return { socket, connection: hello.connection };
}

function report(t: ViewsTest, focused: boolean, widgets: WidgetReport[] = []): ReportWidgetsParams {
  return {
    workspaceId: t.id,
    widgets,
    fileErrors: [{ file: ".omfp/init.ts", message: "boom" }],
    window: { focused, activeView: "default", threadId: null, views: [], commands: [] },
  };
}

const RENDERED: WidgetReport = {
  console: [],
  errors: [],
  instance: "./widgets/clock",
  jobs: [],
  name: "clock",
  reference: "./widgets/clock",
  source: "workspace",
  state: "rendered",
  text: "12:00",
};

function isRequest(frame: ServerFrame): frame is Extract<ServerFrame, { type: "window_request" }> {
  return frame.type === "window_request";
}

// spec: DMN-205, PRT-043, PRT-116, PRT-123
test("windows report what they show; windows.list orders them by focus and views.errors gathers their errors", async () => {
  const t = await viewsTest(WORKSPACE);
  running.push(t);
  const first = await window(t, "first");
  const second = await window(t, "second");
  resultOf(await first.socket.request("widgets.report", report(t, true)));
  resultOf(await second.socket.request("widgets.report", report(t, false, [{ ...RENDERED, state: "render_error" }])));
  const list = (await call(t, "windows.list", { workspaceId: t.id })) as WindowList;
  expect(list.windows.map(({ windowId, focused, errors }) => ({ windowId, focused, errors }))).toEqual([
    { windowId: first.connection, focused: true, errors: 1 },
    { windowId: second.connection, focused: false, errors: 2 },
  ]);
  expect(await call(t, "views.errors", { workspaceId: t.id })).toEqual({
    windows: [
      { client: "first", errors: [{ file: ".omfp/init.ts", message: "boom" }] },
      { client: "second", errors: [{ file: ".omfp/init.ts", message: "boom" }] },
    ],
  });
  expect(await call(t, "windows.state", { windowId: second.connection })).toMatchObject({
    client: "second",
    widgets: [{ state: "render_error" }],
  });
  // The second window takes the focus: it comes first.
  resultOf(await second.socket.request("widgets.report", report(t, true)));
  const refocused = (await call(t, "windows.list", {})) as WindowList;
  expect(refocused.windows[0]?.windowId).toBe(second.connection);
  second.socket.close();
  await expect(call(t, "windows.state", { windowId: second.connection })).rejects.toThrow("no omfp window");
});

// spec: PRT-681
test("windows.list and windows.state name each window's modus, none as null", async () => {
  const t = await viewsTest(WORKSPACE);
  running.push(t);
  const shown = await window(t, "omfp/web");
  const base = report(t, true);
  for (const [modus, named] of [
    ["finops", "finops"],
    [null, null],
    [7, null],
  ]) {
    resultOf(await shown.socket.request("widgets.report", { ...base, window: { ...base.window, modus } }));
    expect(((await call(t, "windows.list", {})) as WindowList).windows[0]?.modus).toBe(named as string | null);
    expect(await call(t, "windows.state", { windowId: shown.connection })).toMatchObject({ modus: named });
  }
});

// spec: PRT-632
test("windows.list and windows.state preserve valid context and omit missing or malformed context", async () => {
  const t = await viewsTest(WORKSPACE);
  running.push(t);
  const shown = await window(t, "omfp/web");
  const base = report(t, true);
  const outputs = async () => [
    ((await call(t, "windows.list", { workspaceId: t.id })) as WindowList).windows[0],
    await call(t, "windows.state", { windowId: shown.connection }),
  ];
  for (const context of ["workspace", "draft", "thread"]) {
    resultOf(await shown.socket.request("widgets.report", { ...base, window: { ...base.window, context } }));
    for (const output of await outputs()) expect(output).toMatchObject({ windowId: shown.connection, context });
  }
  for (const context of ["unknown", null, 1, { kind: "workspace" }, undefined]) {
    resultOf(await shown.socket.request("widgets.report", { ...base, window: { ...base.window, context } }));
    for (const output of await outputs()) expect(output).not.toHaveProperty("context");
  }
});

// spec: PRT-460
test("windows.list and windows.state name the native desktop window of a window; a browser tab has none", async () => {
  const t = await viewsTest(WORKSPACE);
  running.push(t);
  const desktop = await window(t, "omfp/web");
  const browser = await window(t, "omfp/web");
  const native = { host: "pike", pid: 4242, title: "omfp · 2" };
  const withNative = report(t, true);
  resultOf(
    await desktop.socket.request("widgets.report", {
      ...withNative,
      window: { ...withNative.window, desktop: native },
    }),
  );
  resultOf(await browser.socket.request("widgets.report", report(t, false)));
  const list = (await call(t, "windows.list", {})) as WindowList;
  expect(list.windows.map(({ windowId, desktop }) => ({ windowId, desktop }))).toEqual([
    { windowId: desktop.connection, desktop: native },
    { windowId: browser.connection, desktop: null },
  ]);
  expect(await call(t, "windows.state", { windowId: desktop.connection })).toMatchObject({ desktop: native });
  // A malformed one reads as none; a long title is clipped.
  const long = { host: "pike", pid: 4242, title: "x".repeat(300) };
  resultOf(
    await browser.socket.request("widgets.report", {
      ...withNative,
      window: { ...withNative.window, desktop: long },
    }),
  );
  const clipped = (await call(t, "windows.state", { windowId: browser.connection })) as { desktop: { title: string } };
  expect([...clipped.desktop.title].length).toBe(201);
  resultOf(
    await browser.socket.request("widgets.report", {
      ...withNative,
      window: { ...withNative.window, desktop: { host: "pike", pid: "4242", title: "omfp · 1" } },
    } as unknown as ReportWidgetsParams),
  );
  expect(await call(t, "windows.state", { windowId: browser.connection })).toMatchObject({ desktop: null });
});

// spec: DMN-1440
test("windows.check_widget renders a declared widget out of sight in the focused window at its current version", async () => {
  const t = await viewsTest(WORKSPACE);
  running.push(t);
  const state = await views(t, "the widget", (state) => state.widgets.length === 1);
  const shown = await window(t, "shown");
  resultOf(await shown.socket.request("widgets.report", report(t, true)));
  const checking = call(t, "windows.check_widget", { workspaceId: t.id, widget: "clock" }) as Promise<WidgetChecked>;
  const request = await shown.socket.next("the check request", isRequest);
  expect(request.request).toEqual({
    kind: "check_widget",
    reference: "./widgets/clock",
    version: state.widgets[0]?.version ?? null,
    timeoutMs: 4000,
  });
  resultOf(
    await shown.socket.request("windows.answer", {
      requestId: request.id,
      answer: { kind: "checked", report: RENDERED, settled: true },
    }),
  );
  expect(await checking).toEqual({ windowId: shown.connection, report: RENDERED, settled: true });
  await expect(call(t, "windows.check_widget", { workspaceId: t.id, widget: "nothing" })).rejects.toThrow(
    "declares no widget nothing",
  );
});

// spec: DMN-1360
test("a connection that only said hello is never the window notify.send or windows.run picks", async () => {
  const t = await viewsTest(WORKSPACE);
  running.push(t);
  const shown = await window(t, "shown");
  resultOf(await shown.socket.request("widgets.report", report(t, false)));
  // A script's connection (`omfp call`): newer and used last, no window state reported.
  const script = await window(t, "omfp/cli");
  expect(resultOf(await script.socket.request("notify.send", { title: "Deploy", body: "Done" }))).toEqual({
    window: true,
    devices: 0,
  });
  const notice = await shown.socket.next("the notify request", isRequest);
  expect(notice.request).toMatchObject({ kind: "notify", title: "Deploy", body: "Done" });
  const ran = script.socket.request("windows.run", { command: "view", args: ["default"] });
  const request = await shown.socket.next("the run request", (frame) => isRequest(frame) && frame.id !== notice.id);
  resultOf(
    await shown.socket.request("windows.answer", {
      requestId: (request as { id: string }).id,
      answer: { kind: "ran", command: "view.switch" },
    }),
  );
  expect(resultOf(await ran)).toEqual({ windowId: shown.connection, command: "view.switch" });
  expect(script.socket.frames.filter(isRequest)).toEqual([]);
  // With the window gone, nobody is notified: the script's own connection is no target.
  shown.socket.close();
  await shown.socket.closed;
  const listed = async () => (resultOf(await script.socket.request("windows.list", {})) as WindowList).windows;
  await within(
    "the window to go",
    (async () => {
      while ((await listed()).length > 0) {}
    })(),
  );
  const alone = await script.socket.request("notify.send", { title: "Deploy", body: "Done" });
  expect(alone).toMatchObject({ ok: false, error: { code: "not_found" } });
  expect(script.socket.frames.filter(isRequest)).toEqual([]);
});

/** Answers the next check request of `shown` with `RENDERED`; the request it answered. */
async function answerCheck(
  shown: { socket: RawSocket },
  seen: Set<string>,
): Promise<Extract<ServerFrame, { type: "window_request" }>> {
  const request = await shown.socket.next("a check request", (frame) => isRequest(frame) && !seen.has(frame.id));
  if (!isRequest(request)) throw new Error("no request");
  seen.add(request.id);
  resultOf(
    await shown.socket.request("windows.answer", {
      requestId: request.id,
      answer: { kind: "checked", report: RENDERED, settled: true },
    }),
  );
  return request;
}

const USER_INIT = {
  "init.ts":
    'export default (ctx) => { ctx.widgets.define("canvas", "./canvas.tsx"); ctx.widgets.define("clock", "./clock.tsx"); };\n',
  "canvas.tsx": "export default () => <p>canvas</p>;\n",
  "clock.tsx": "export default () => <p>the user's clock</p>;\n",
};

// spec: DMN-1440, PRT-610
test("windows.check_widget renders a widget the user's init file declares in a window without a workspace", async () => {
  const t = await viewsTest(null, { userInit: USER_INIT });
  running.push(t);
  await until(t.client, "the user's widgets", (model) => model.index.widgets.length === 2);
  const canvas = t.client.model.index.widgets.find((widget) => widget.name === "canvas");
  const shown = await window(t, "shown");
  resultOf(
    await shown.socket.request("widgets.report", {
      workspaceId: null,
      widgets: [],
      window: { focused: true, activeView: "default", threadId: null, views: [], commands: [] },
    }),
  );
  const seen = new Set<string>();
  for (const widget of ["canvas", "omfp:canvas", "./widgets/canvas"]) {
    const checking = call(t, "windows.check_widget", { widget }) as Promise<WidgetChecked>;
    const request = await answerCheck(shown, seen);
    expect(request.request).toEqual({
      kind: "check_widget",
      reference: "./widgets/canvas",
      version: canvas?.version ?? null,
      timeoutMs: 4000,
    });
    expect(await checking).toEqual({ windowId: shown.connection, report: RENDERED, settled: true });
  }
  await expect(call(t, "windows.check_widget", { widget: "nothing" })).rejects.toThrow(
    "the user's init file declares no widget nothing",
  );
  await expect(call(t, "windows.check_widget", { widget: "omfp:chat" })).rejects.toThrow("is a built-in widget");
});

// spec: DMN-1440, PRT-610
test("windows.check_widget resolves a name in the window's workspace first, then in the user's declarations", async () => {
  const t = await viewsTest(WORKSPACE, { userInit: USER_INIT });
  running.push(t);
  await until(t.client, "the user's widgets", (model) => model.index.widgets.length === 2);
  const user = (name: string) => t.client.model.index.widgets.find((widget) => widget.name === name);
  // The workspace's own clock, once its init.ts loaded over the user's.
  const state = await views(t, "the workspace's clock", (state) =>
    state.widgets.some((widget) => widget.name === "clock" && widget.version !== user("clock")?.version),
  );
  const own = state.widgets.find((widget) => widget.name === "clock");
  const shown = await window(t, "shown");
  resultOf(await shown.socket.request("widgets.report", report(t, true)));
  const seen = new Set<string>();
  const versionOf = async (params: Record<string, unknown>) => {
    const checking = call(t, "windows.check_widget", params) as Promise<WidgetChecked>;
    const request = await answerCheck(shown, seen);
    await checking;
    return (request.request as { version?: string | null }).version;
  };
  // The workspace's clock wins over the user's; the user's canvas is found where the workspace has none.
  expect(await versionOf({ workspaceId: t.id, widget: "clock" })).toBe(own?.version);
  expect(await versionOf({ workspaceId: t.id, widget: "omfp:canvas" })).toBe(user("canvas")?.version);
  // Without `workspaceId`, the workspace the window shows.
  expect(await versionOf({ widget: "clock" })).toBe(own?.version);
  expect(await versionOf({ windowId: shown.connection, widget: "canvas" })).toBe(user("canvas")?.version);
  await expect(call(t, "windows.check_widget", { workspaceId: t.id, widget: "nothing" })).rejects.toThrow(
    "declares no widget nothing",
  );
});

// spec: DMN-206, PRT-124
test("windows.run runs a command in the focused window and maps its refusals", async () => {
  const t = await viewsTest(WORKSPACE);
  running.push(t);
  const shown = await window(t, "shown");
  resultOf(await shown.socket.request("widgets.report", report(t, true)));
  const ran = call(t, "windows.run", { command: "view", args: ["default"] });
  const request = await shown.socket.next("the run request", isRequest);
  expect(request.request).toEqual({ kind: "run_command", command: "view", args: ["default"] });
  resultOf(
    await shown.socket.request("windows.answer", {
      requestId: request.id,
      answer: { kind: "ran", command: "view.switch" },
    }),
  );
  expect(await ran).toEqual({ windowId: shown.connection, command: "view.switch" });
  const refused = call(t, "windows.run", { command: "nope" });
  const second = await shown.socket.next(
    "the second run request",
    (frame) => isRequest(frame) && frame.id !== request.id,
  );
  resultOf(
    await shown.socket.request("windows.answer", {
      requestId: (second as { id: string }).id,
      answer: { kind: "not_run", reason: "unknown", message: "no command nope" },
    }),
  );
  await expect(refused).rejects.toThrow("no command nope");
});
