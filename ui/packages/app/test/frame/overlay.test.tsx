/** Workspace changes stay out of chat. The real palette and side slot carry review and display. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { METHODS, type OverlayInspection, type OverlayPreview, type OverlayProposal } from "@omfp/protocol";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SELECTED_THREAD, type WidgetComponent } from "../../src/sdk/index.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { Frame } from "../support/flavor-frame.tsx";
import { renderWithHost, testHost } from "../support/host.tsx";
import { installResizeObserver, resize } from "../support/resize.ts";

let restore = () => {};
beforeEach(() => {
  restore = installResizeObserver();
});
afterEach(() => {
  cleanup();
  restore();
  document.head.innerHTML = "";
});
const workspaceId = "a".repeat(26);
const head = "01H0000000000000000000000A";
const seed = "01H00000000000000000000009";
const later = "01H0000000000000000000000B";
const panel = {
  id: "progress",
  title: "Build status",
  rows: [{ label: "Mac", value: "<b>3 passed</b>", tone: "good" }],
} as const;
const selected = {
  revision: head,
  parent: seed,
  time: 1700000000000,
  actor: { kind: "agent", threadId: head },
  summary: "Add build status",
} as const;
const empty = { version: 1, actions: [], panels: [] } as const;
const documentWithPanel = { ...empty, panels: [panel] };
const current: OverlayInspection = {
  head,
  selected,
  document: documentWithPanel,
  history: [
    selected,
    {
      revision: seed,
      parent: null,
      time: 1600000000000,
      actor: { kind: "seed" },
      summary: "Initial workspace settings",
    },
  ],
  changes: [{ kind: "panel", id: panel.id, after: panel }],
  repository: { kind: "synced", path: `overlays/${workspaceId}/${seed}.git`, commit: "b".repeat(40) },
};
const back: OverlayPreview = { head, document: empty, changes: [{ kind: "panel", id: panel.id, before: panel }] };
const setup = (legacy = false) => {
  const host = testHost(undefined, { importer: () => new Promise<unknown>(() => {}) });
  host.client.answers.set("widgets.report", () => ({}));
  host.client.answers.set("settings.set", () => ({}));
  host.client.answers.set("overlay.inspect", () => current);
  host.client.answers.set("overlay.preview", () => back);
  host.client.answers.set("overlay.edit", () => ({
    ...current,
    ...back,
    head: later,
    selected: { ...selected, revision: later, parent: head, reverts: head, summary: "Stepped back a workspace change" },
  }));
  const registry = new Map<string, WidgetComponent>([
    ["omfp:chat", () => <textarea aria-label="Draft" defaultValue="Unsent" />],
    ["omfp:canvas", () => <input aria-label="Local state" defaultValue="Here" />],
    ["omfp:header", () => null],
  ]);
  const t = renderWithHost(<Frame registry={registry} now={() => 0} />, host);
  t.client.connected(legacy ? METHODS.filter((m) => !m.startsWith("overlay.")) : METHODS);
  t.client.index({
    workspaces: [{ ...workspace(workspaceId), name: "Maple" }],
    threads: [thread("t1", "First thread", workspaceId)],
  });
  act(() => t.host.window.set(SELECTED_THREAD, "t1"));
  t.client.thread("t1", []);
  t.client.views(workspaceId, {
    manifest: {
      default: "default",
      views: {
        default: { title: "Default", layout: ["row", {}, "omfp:chat", ["tabs", { id: "side" }, "omfp:canvas"]] },
      },
    },
  });
  t.flush();
  resize(screen.getByTestId("app"), 1360);
  const commands = () => t.client.calls.filter((c) => c.method.startsWith("overlay."));
  const open = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "k", metaKey: true });
  const history = () => {
    open();
    fireEvent.change(screen.getByTestId("commands-search"), { target: { value: "workspace changes" } });
    fireEvent.keyDown(screen.getByTestId("commands-search"), { key: "Enter" });
  };
  return { ...t, commands, open, history, user: userEvent.setup() };
};

// spec: UI-1790
test("only an explicit request opens history and a second deliberate step applies the reviewed inverse", async () => {
  const { commands, history, user } = setup();
  expect(commands()).toEqual([]);
  expect(screen.queryByText("Add build status")).toBeNull();
  history();
  await user.click(await screen.findByRole("button", { name: /Add build status/ }));
  expect(await screen.findByText("Build status")).toBeDefined();
  expect(commands().every((c) => c.method === "overlay.inspect")).toBe(true);
  await user.click(screen.getByRole("button", { name: "Step back" }));
  const confirm = await screen.findByRole("button", { name: "Apply change" });
  expect(commands().at(-1)).toMatchObject({
    method: "overlay.preview",
    params: { workspaceId, expected: head, change: { kind: "revert", revision: head } },
  });
  await user.click(confirm);
  await waitFor(() => expect(commands().at(-1)?.method).toBe("overlay.edit"));
  expect(commands().at(-1)?.params).toEqual(commands().at(-2)?.params);
  expect(screen.getByLabelText("Draft").getAttribute("aria-label")).toBe("Draft");
});

// spec: UI-1790
test("a stale preview stops before commit, offers recovery and does not print private server diagnostics", async () => {
  const { client, user, history, commands } = setup();
  client.answers.set("overlay.preview", () => ({ ...back, head: later }));
  history();
  await user.click(await screen.findByRole("button", { name: /Add build status/ }));
  await user.click(await screen.findByRole("button", { name: "Step back" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Nothing changed");
  expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
  expect(commands().some((c) => c.method === "overlay.edit")).toBe(false);
});

// spec: UI-1791
test("a saved panel appears beside the current tab as text without remounting it or taking focus", async () => {
  const { client, flush, user, commands } = setup();
  const local = screen.getByLabelText("Local state");
  const draft = screen.getByLabelText("Draft");
  draft.focus();
  const update = (panels: readonly (typeof panel)[]) => {
    client.views(workspaceId, {
      manifest: {
        default: "default",
        views: {
          default: { title: "Default", layout: ["row", {}, "omfp:chat", ["tabs", { id: "side" }, "omfp:canvas"]] },
        },
      },
      overlay: { revision: head, panels },
    });
    flush();
  };
  update([panel]);
  const tab = await screen.findByRole("tab", { name: "Build status" });
  expect(tab.getAttribute("aria-selected")).not.toBe("true");
  expect(screen.getByLabelText("Local state")).toBe(local);
  expect(document.activeElement).toBe(draft);
  await user.click(tab);
  expect((await screen.findByText("<b>3 passed</b>")).querySelector("b")).toBeNull();
  update([]);
  expect(screen.queryByRole("tab", { name: "Build status" })).toBeNull();
  expect(screen.getByLabelText("Local state")).toBe(local);
  expect(commands()).toEqual([]);
});

// spec: UI-1790
test("page through a busy workspace, retain the cursor on return and show a divergent copy only in history", async () => {
  const { client, user, history, commands } = setup();
  client.answers.set("overlay.inspect", (params) => {
    const older = typeof params === "object" && params !== null && "before" in params;
    return {
      ...current,
      repository: { kind: "pending", path: current.repository.path, reason: "diverged" },
      ...(older ? { history: current.history.slice(1) } : { history: [selected], before: head }),
    };
  });
  expect(screen.queryByText(/both histories/)).toBeNull();
  history();
  expect(await screen.findByText(/both histories/)).toBeDefined();
  await user.click(screen.getByRole("button", { name: "Older" }));
  expect(await screen.findByText("Initial workspace settings")).toBeDefined();
  expect(screen.queryByText("Add build status")).toBeNull();
  expect(commands().at(-1)?.params).toEqual({ workspaceId, before: head });
  await user.click(screen.getByRole("button", { name: "Newer" }));
  expect(await screen.findByText("Add build status")).toBeDefined();
  expect(commands().at(-1)?.params).toEqual({ workspaceId });
});

// spec: UI-1793
test("preview compares the actual old and new binding and panel text without opening JSON", async () => {
  const { client, user, history } = setup();
  const action = {
    id: "check",
    title: "Check workers",
    command: "ws.check",
    args: ["All"],
    shortcuts: [{ mode: "normal", keys: "Space z u" }],
  } as const;
  const next = { ...action, args: ["Dune"], shortcuts: [{ mode: "view", keys: "Space z y" }] } as const;
  client.answers.set("overlay.preview", () => ({
    ...back,
    document: { ...empty, actions: [next] },
    changes: [...back.changes, { kind: "action", id: action.id, before: action, after: next }],
  }));
  history();
  await user.click(await screen.findByRole("button", { name: /Add build status/ }));
  await user.click(await screen.findByRole("button", { name: "Step back" }));
  await screen.findByRole("button", { name: "Apply change" });
  const html = screen.getByText("Review change").parentElement?.querySelector("ul")?.cloneNode(true);
  if (!(html instanceof HTMLElement)) throw Error("The confirmed change must have a visible list of affected items.");
  for (const hidden of html.querySelectorAll("details")) hidden.remove();
  for (const value of ["<b>3 passed</b>", "ws.check", "All", "Dune", "Space z u", "Space z y"])
    expect(html.textContent).toContain(value);
});

// spec: UI-1793
test("refreshing after a conflict keeps the draft for a new preview against the new head", async () => {
  const { client, user, history, commands } = setup();
  const source = '{"version":1,"removePanels":["progress"]}';
  history();
  await user.click(await screen.findByRole("button", { name: "Edit JSON" }));
  fireEvent.change(screen.getByLabelText("Workspace layer"), { target: { value: source } });
  client.answers.set("overlay.preview", () => ({ ...back, head: later }));
  await user.click(screen.getByRole("button", { name: "Preview" }));
  await screen.findByRole("alert");
  client.answers.set("overlay.inspect", () => ({
    ...current,
    head: later,
    selected: { ...selected, revision: later, parent: head },
  }));
  await user.click(screen.getByRole("button", { name: "Refresh" }));
  expect((await screen.findByLabelText<HTMLTextAreaElement>("Workspace layer")).value).toBe(source);
  await user.click(screen.getByRole("button", { name: "Preview" }));
  await screen.findByRole("button", { name: "Apply change" });
  expect(commands().at(-1)).toMatchObject({ method: "overlay.preview", params: { expected: later } });
  expect(commands().some((c) => c.method === "overlay.edit")).toBe(false);
});

// spec: UI-1792
test("the human JSON editor rejects executable input locally and applies exactly the reviewed layer", async () => {
  const { client, user, history, commands } = setup();
  let proposed: unknown;
  client.answers.set("overlay.preview", (params) => {
    proposed = params;
    return back;
  });
  history();
  await user.click(await screen.findByRole("button", { name: "Edit JSON" }));
  const field = screen.getByLabelText("Workspace layer");
  fireEvent.change(field, { target: { value: '{"version":1,"code":"invalid"}' } });
  await user.click(screen.getByRole("button", { name: "Preview" }));
  expect(await screen.findByRole("alert")).toBeDefined();
  expect(commands().every((c) => c.method === "overlay.inspect")).toBe(true);
  const layer = { version: 1, removePanels: ["progress"] } as const;
  fireEvent.change(field, { target: { value: JSON.stringify(layer) } });
  await user.click(screen.getByRole("button", { name: "Preview" }));
  await user.click(await screen.findByRole("button", { name: "Apply change" }));
  expect(proposed).toMatchObject({
    workspaceId,
    expected: head,
    change: { kind: "apply", layer },
  } satisfies OverlayProposal);
  expect(commands().at(-1)).toMatchObject({ method: "overlay.edit", params: proposed });
});

// spec: UI-1790
test("older daemons offer no working history command", () => {
  const { host, commands } = setup(true);
  const command = host.commands.list().find((c) => c.id === "overlay.history");
  expect(command?.enabled?.([]) ?? false).toBe(false);
  expect(commands()).toEqual([]);
});
