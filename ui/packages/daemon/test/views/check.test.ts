// `workspaces.check`'s "## Widgets" section: the declared widgets and the live mounted ones rendered out of sight in
// the user's window, answered by a raw window socket.

import { afterEach, expect, test } from "bun:test";
import { PROTOCOL_VERSION, type ServerFrame, type WidgetReport } from "@omfp/protocol";
import { RawSocket, resultOf } from "../kernel/support.ts";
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

function rendered(name: string, errors: string[] = []): WidgetReport {
  return {
    console: [],
    errors,
    instance: `./widgets/${name}`,
    jobs: [],
    name,
    reference: `./widgets/${name}`,
    source: "workspace",
    state: errors.length === 0 ? "rendered" : "render_error",
    text: "",
  };
}

type Request = Extract<ServerFrame, { type: "window_request" }>;

function isRequest(frame: ServerFrame): frame is Request {
  return frame.type === "window_request";
}

// spec: DMN-1431, DMN-1432
test("workspaces.check renders the live mounted widgets out of sight after the declared ones, naming each mount", async () => {
  const t = await viewsTest(WORKSPACE);
  running.push(t);
  await call(t, "views.mount", {
    workspaceId: t.id,
    id: "livecode",
    code: "export default function Live() {\n  throw new Error('live boom');\n}\n",
  });
  await views(t, "the live widget", (state) => state.widgets.some((widget) => widget.name === "livecode"));
  const socket = await RawSocket.open(t.test.daemon.url);
  sockets.push(socket);
  resultOf(
    await socket.request("system.hello", { token: t.test.daemon.token, protocol: PROTOCOL_VERSION, client: "w" }),
  );
  resultOf(
    await socket.request("widgets.report", {
      workspaceId: t.id,
      widgets: [],
      fileErrors: [],
      window: { focused: true, activeView: "default", threadId: null, views: [], commands: [] },
    }),
  );
  const checking = call(t, "workspaces.check", { workspaceId: t.id }) as Promise<{ text: string }>;
  // The window answers each render request: the declared widget renders, the mount's code throws.
  const seen = new Set<string>();
  const references: string[] = [];
  for (let i = 0; i < 2; i++) {
    const request = await socket.next(
      "a check request",
      (frame): frame is Request => isRequest(frame) && !seen.has(frame.id),
    );
    seen.add(request.id);
    if (request.request.kind !== "check_widget") throw new Error(`unexpected ${request.request.kind}`);
    const reference = request.request.reference;
    references.push(reference);
    const name = reference.replace("./widgets/", "");
    const report = name === "livecode" ? rendered(name, ["Error: live boom"]) : rendered(name);
    resultOf(
      await socket.request("windows.answer", {
        requestId: request.id,
        answer: { kind: "checked", report, settled: true },
      }),
    );
  }
  expect(references).toEqual(["./widgets/clock", "./widgets/livecode"]);
  const { text } = await checking;
  const widgets = text.slice(text.indexOf("## Widgets"));
  expect(widgets).toMatch(/- clock: rendered in window \d+\n/);
  expect(widgets).toMatch(/- mount livecode \(views\.mount code\): render error in window \d+\n {2}- Error: live boom/);
}, 60_000);

// spec: DMN-1433
test("workspaces.check names a live mounted widget it cannot render and why", async () => {
  const t = await viewsTest(WORKSPACE);
  running.push(t);
  await call(t, "views.mount", { workspaceId: t.id, id: "livecode", code: "export default () => <p>live</p>;\n" });
  await views(t, "the live widget", (state) => state.widgets.some((widget) => widget.name === "livecode"));
  const socket = await RawSocket.open(t.test.daemon.url);
  sockets.push(socket);
  resultOf(
    await socket.request("system.hello", { token: t.test.daemon.token, protocol: PROTOCOL_VERSION, client: "w" }),
  );
  resultOf(
    await socket.request("widgets.report", {
      workspaceId: t.id,
      widgets: [],
      fileErrors: [],
      window: { focused: true, activeView: "default", threadId: null, views: [], commands: [] },
    }),
  );
  const checking = call(t, "workspaces.check", { workspaceId: t.id }) as Promise<{ text: string }>;
  // The window renders the declared widget, and cannot run the mount's.
  const seen = new Set<string>();
  for (let i = 0; i < 2; i++) {
    const request = await socket.next(
      "a check request",
      (frame): frame is Request => isRequest(frame) && !seen.has(frame.id),
    );
    seen.add(request.id);
    if (request.request.kind !== "check_widget") throw new Error(`unexpected ${request.request.kind}`);
    const name = request.request.reference.replace("./widgets/", "");
    const answer =
      name === "livecode"
        ? { kind: "not_run", message: "the window is busy" }
        : { kind: "checked", report: rendered(name), settled: true };
    resultOf(await socket.request("windows.answer", { requestId: request.id, answer }));
  }
  const widgets = (await checking).text;
  expect(widgets.slice(widgets.indexOf("## Widgets"))).toMatch(
    /- mount livecode \(views\.mount code\): not rendered: omfp window \d+ could not render \.\/widgets\/livecode: the window is busy/,
  );
}, 60_000);
