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
import { RawSocket, resultOf, within } from "../kernel/support.ts";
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

// spec: DMN-983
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
