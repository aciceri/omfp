/** L4: the window's modus (D-42): its commands in the palette, its views and keys over a workspace's, and where a window
 * starts. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Modus } from "@omfp/protocol";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { buildChoices } from "../../src/frame/palette-model.ts";
import { SELECTED_THREAD, type WidgetComponent } from "../../src/sdk/index.ts";
import { LAST_MODUS, MODUS, openModus } from "../../src/sdk/modus.ts";
import type { KeyValueStorage } from "../../src/sdk/window-store.ts";
import type { WidgetRegistry } from "../../src/view/resolve.ts";
import { FLAVOR_SETTINGS, thread, workspace } from "../support/fixtures.ts";
import { Frame } from "../support/flavor-frame.tsx";
import { ManualTimers, renderWithHost, testHost } from "../support/host.tsx";
import { installResizeObserver } from "../support/resize.ts";

let restore = () => {};
beforeEach(() => {
  restore = installResizeObserver();
});
afterEach(() => {
  cleanup();
  restore();
});

const stub =
  (name: string): WidgetComponent =>
  () => <p>{name}</p>;
const registry: WidgetRegistry = new Map<string, WidgetComponent>([
  ["omfp:header", stub("header")],
  ["omfp:chat", stub("chat")],
  ["omfp:jobs", stub("jobs")],
]);

const MANIFEST = {
  default: "chat",
  views: { chat: { title: "Chat", layout: "omfp:chat" }, web: { title: "Web", layout: "omfp:header" } },
};
const FINOPS: Modus = {
  id: "finops",
  title: "FinOps",
  description: "Costs",
  views: [
    { id: "chat", title: "Spending", layout: "omfp:jobs" },
    { id: "talk", title: "Talk", layout: "omfp:chat" },
  ],
  keymap: [{ mode: "normal", keys: "g q", command: "view.switch", args: ["finops:talk"] }],
};
const DEVOPS: Modus = { id: "devops", title: "DevOps", views: [], keymap: [] };

class Memory implements KeyValueStorage {
  readonly values = new Map<string, string>();
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
}

function open(modi: Modus[] | null = [FINOPS, DEVOPS]) {
  const base = testHost(undefined, { reportTimers: new ManualTimers(), noticeTimers: new ManualTimers() });
  base.client.answers.set("widgets.report", () => ({}));
  const t = renderWithHost(<Frame registry={registry} now={() => 0} />, base);
  t.client.connected();
  t.client.index({
    workspaces: [workspace("w1", [], ["t1", "t2"])],
    threads: [thread("t1", "One", "w1"), thread("t2", "Two", "w1")],
    settings: { ...FLAVOR_SETTINGS, ...(modi === null ? {} : { modi }) },
  });
  t.client.views("w1", { manifest: MANIFEST });
  act(() => t.host.window.set(SELECTED_THREAD, "t1"));
  t.flush();
  return {
    ...t,
    run: (command: string, args: string[] = []) => act(() => void t.host.commands.run(command, args)),
    shown: () => screen.getAllByTestId("view").find((view) => view.closest("[style*='display: none']") === null),
  };
}

const shownId = (t: ReturnType<typeof open>) => t.shown()?.dataset.view;
const modusCommands = (t: ReturnType<typeof open>) =>
  t.host.commands
    .list()
    .filter(({ id }) => id.startsWith("modus."))
    .map(({ id, title }) => [id, title]);

// spec: UI-1880
test("each modus is a command of the palette, and a window without one has none", () => {
  const t = open();
  expect(modusCommands(t)).toEqual([
    ["modus.general", "Modus: General (current)"],
    ["modus.finops", "Modus: FinOps"],
    ["modus.devops", "Modus: DevOps"],
  ]);
  const rows = buildChoices({
    commands: t.host.commands.list(),
    scopes: [],
    bindings: [],
    threads: [],
    workspaces: new Map(),
    views: [],
    recent: [],
    phone: true,
  });
  const row = rows.find(({ id }) => id === "modus.finops");
  expect(row).toMatchObject({ kind: "command", section: "suggested" });
  expect(row?.search.some((words) => words.includes("operating mode"))).toBe(true);
  cleanup();
  expect(modusCommands(open(null))).toEqual([]);
});

// spec: UI-1881
// spec: UI-1882
test("a modus puts its views first over the same thread, and each modus remembers its own view", () => {
  const t = open();
  t.run("view.switch", ["web"]);
  expect(shownId(t)).toBe("web");
  t.run("modus.finops");
  expect(shownId(t)).toBe("finops:chat");
  expect(t.host.window.get(SELECTED_THREAD)).toBe("t1");
  // The workspace's own view of the same name stays its own.
  t.run("view.switch", ["chat"]);
  expect(shownId(t)).toBe("chat");
  t.run("view.switch", ["finops:talk"]);
  t.run("modus.general");
  expect(shownId(t)).toBe("web");
  t.run("modus.finops");
  expect(shownId(t)).toBe("finops:talk");
  // A modus without views keeps the workspace's.
  t.run("modus.devops");
  expect(shownId(t)).toBe("chat");
});

// spec: UI-1881
test("the keys of a modus work in it only", () => {
  const t = open();
  const press = () => {
    fireEvent.keyDown(document.body, { key: "g" });
    fireEvent.keyDown(document.body, { key: "q" });
  };
  press();
  expect(shownId(t)).toBe("chat");
  t.run("modus.finops");
  press();
  expect(shownId(t)).toBe("finops:talk");
});

// spec: UI-1883
test("the window follows the declarations: a modus taken away shows as none and comes back", () => {
  const t = open();
  t.run("modus.finops");
  const declare = (modi: Modus[]) => {
    act(() => t.client.indexEvents({ kind: "settings_changed", settings: { ...FLAVOR_SETTINGS, modi } }));
    t.flush();
  };
  declare([DEVOPS]);
  expect(shownId(t)).toBe("chat");
  expect(modusCommands(t)).toContainEqual(["modus.general", "Modus: General (current)"]);
  expect(modusCommands(t).map(([id]) => id)).not.toContain("modus.finops");
  declare([FINOPS, DEVOPS]);
  expect(shownId(t)).toBe("finops:chat");
});

// spec: UI-1884
test("a window opens in the modus asked for, else its own from before the reload, else the device's last", () => {
  const device = new Memory();
  const session = new Memory();
  const start = (from: { launch?: string; app?: string; session?: Memory }) => {
    const { host } = testHost(undefined, { storage: device });
    openModus(host, { launch: from.launch, app: from.app, session: from.session ?? new Memory() });
    return host;
  };
  const first = start({ session });
  expect(first.window.get(MODUS)).toBe("general");
  first.window.set(MODUS, "finops");
  expect(start({}).window.get(MODUS)).toBe("finops");
  // Asked for once, it is not what the device starts in.
  expect(start({ launch: "devops" }).window.get(MODUS)).toBe("devops");
  expect(start({}).window.get(MODUS)).toBe("finops");
  const second = start({});
  second.window.set(MODUS, "devops");
  expect(start({ session }).window.get(MODUS)).toBe("finops");
  // A view's app is in the modus of its view, whatever the device does.
  const app = start({ app: "finops:chat", session: new Memory() });
  expect(app.window.get(MODUS)).toBe("finops");
  app.window.set(MODUS, "general");
  expect(start({}).window.get(LAST_MODUS)).toBe("devops");
  expect(start({ app: "web" }).window.get(MODUS)).toBe("general");
});
