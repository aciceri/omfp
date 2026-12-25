/** DMN-1809, DMN-1810. The workspace owns its palette even when no window is open. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { viewsTopic } from "@omfp/protocol";
import { client, RawSocket, removeDir, testDaemon, until } from "../kernel/support.ts";

const action = {
  id: "night",
  title: "Night shift",
  command: "theme.set",
  args: ["dark"],
  shortcuts: [{ mode: "normal", keys: "Space z n" }],
} as const;
const put = { kind: "put", action } as const;

// spec: DMN-1809, PRT-655
test("edits publish atomically to the right workspace, survive restart and undo without rolling back another change", async () => {
  let t = await testDaemon();
  let ui = client(t.daemon);
  try {
    const [a, b] = (await ui.call("workspaces.list", {})).workspaces;
    if (!a || !b) throw new Error("Missing test workspaces");
    const workspaceId = a.id;
    ui.subscribe(viewsTopic(workspaceId));
    await until(ui, "first view", (m) => m.views.has(workspaceId));
    const list = () => ui.call("palette.list", { workspaceId });
    const empty = await list();
    expect(empty).toMatchObject({ revision: "initial", actions: [], canUndo: false, window: null });
    const edit = { workspaceId, expected: empty.revision, change: put };
    const results = await Promise.allSettled([ui.call("palette.edit", edit), ui.call("palette.edit", edit)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const stored = await list();
    expect(stored.actions).toEqual([action]);
    expect(stored.canUndo).toBe(true);
    await until(ui, "live shortcut", (m) => m.views.get(workspaceId)?.palette?.revision === stored.revision);
    expect(ui.model.views.get(workspaceId)?.palette?.actions).toEqual([action]);
    expect((await ui.call("palette.list", { workspaceId: b.id })).actions).toEqual([]);
    await expect(ui.call("palette.edit", edit)).rejects.toThrow(/changed.*[Ll]ist/);
    const conflict = { ...action, id: "collision" };
    await expect(
      ui.call("palette.edit", { workspaceId, expected: stored.revision, change: { kind: "put", action: conflict } }),
    ).rejects.toThrow(/shortcut/i);
    await expect(
      ui.call("palette.edit", { workspaceId, expected: stored.revision, change: { kind: "remove", id: "other" } }),
    ).rejects.toThrow(/no action|unknown/i);
    expect(await list()).toEqual(stored);
    ui.close();
    await t.stop();
    t = await testDaemon({}, t);
    ui = client(t.daemon);
    expect(await list()).toEqual(stored);
    const revised = await ui.call("palette.edit", {
      workspaceId,
      expected: stored.revision,
      change: { kind: "put", action: { ...action, args: ["light"] } },
    });
    expect(revised.actions).toHaveLength(1);
    expect(revised.actions[0]?.args).toEqual(["light"]);
    const reset = await ui.call("palette.edit", { workspaceId, expected: revised.revision, change: { kind: "reset" } });
    expect(reset.actions).toEqual([]);
    const undo = await ui.call("palette.edit", { workspaceId, expected: reset.revision, change: { kind: "undo" } });
    expect(undo.actions).toEqual(revised.actions);
    expect(undo.revision).not.toEqual(revised.revision);
    const removed = await ui.call("palette.edit", {
      workspaceId,
      expected: undo.revision,
      change: { kind: "remove", id: "night" },
    });
    expect(removed.actions).toEqual([]);
  } finally {
    ui.close();
    await t.stop();
    removeDir(t);
  }
});

// spec: DMN-1809, DMN-1810
test("raw palette callers cannot widen a change or supply code and a window reports only bounded command metadata", async () => {
  const t = await testDaemon();
  const ui = client(t.daemon);
  try {
    const [a, b] = (await ui.call("workspaces.list", {})).workspaces;
    if (!a || !b) throw new Error("Missing test workspaces");
    const workspaceId = a.id;
    const expected = "initial";
    const call = (value: unknown) => ui.call("palette.edit", value as never);
    for (const input of [
      {},
      { workspaceId, change: put },
      { workspaceId, expected, change: { kind: "remove" } },
      { workspaceId, expected, change: { ...put, code: "invalid" } },
      { workspaceId, expected, change: { kind: "reset", id: "missing" } },
      { workspaceId, expected, change: put, scope: "global" },
      {
        workspaceId,
        expected,
        change: { kind: "put", action: { ...action, shortcuts: [{ mode: "insert", keys: "x" }] } },
      },
    ]) {
      await expect(call(input)).rejects.toThrow(/palette/i);
    }
    await expect(call({ workspaceId, expected, change: { kind: "undo" } })).rejects.toThrow(/undo/i);
    expect((await ui.call("palette.list", { workspaceId })).actions).toEqual([]);
    const sample = {
      id: "theme.set",
      title: "Set theme",
      keys: [{ mode: "normal", keys: "Space t" }],
      aliases: ["theme"],
    } as const;
    const report = (palette: unknown) =>
      ui.call("widgets.report", { workspaceId, widgets: [], window: { focused: true, palette } } as never);
    await report([sample, { id: "view.switch", title: "Switch view", keys: [], aliases: [] }]);
    const list = await ui.call("palette.list", { workspaceId, query: "THEME" });
    expect(list.window?.commands).toEqual([sample]);
    expect(list.window?.total).toBe(1);
    expect((await ui.call("palette.list", { workspaceId: b.id })).window).toBeNull();
    await report([{ ...sample, code: "not for the model" }]);
    expect((await ui.call("palette.list", { workspaceId })).window).toBeNull();
    await report([{ ...sample, title: "x".repeat(401) }]);
    expect((await ui.call("palette.list", { workspaceId })).window).toBeNull();
    await report(Array.from({ length: 44 }, (_, i) => ({ ...sample, id: "action." + i })));
    expect((await ui.call("palette.list", { workspaceId })).window?.commands.length).toBe(40);
    const tail = await ui.call("palette.list", { workspaceId, query: "space t", offset: 40 });
    expect(tail.window?.commands.map(({ id }) => id)).toEqual(["action.40", "action.41", "action.42", "action.43"]);
    expect(tail.window?.total).toBe(44);
  } finally {
    ui.close();
    await t.stop();
    removeDir(t);
  }
});

// spec: DMN-1809
test("a workspace cannot act on a sibling palette, a damaged record leaves the view usable and removal clears it", async () => {
  const t = await testDaemon();
  const ui = client(t.daemon);
  const raw = await RawSocket.ready(t.daemon);
  const db = new Database(join(t.dataDir, "omfp.sqlite"));
  try {
    const [a, b] = (await ui.call("workspaces.list", {})).workspaces;
    if (!a || !b) throw new Error("Missing test workspaces");
    const workspaceId = a.id;
    const edit = { workspaceId, expected: "initial", change: put };
    for (const [method, params] of [
      ["palette.edit", edit],
      ["palette.list", { workspaceId }],
    ] as const) {
      expect(
        await raw.request("workspace.call", { workspaceId: b.id, method: "kernel", params: { method, params } }),
      ).toMatchObject({
        ok: false,
        error: { code: "unauthorized", message: expect.stringContaining("caller's workspace") },
      });
    }
    const saved = await ui.call("palette.edit", edit);
    for (const damaged of ["{", "x".repeat(70001), JSON.stringify({ current: saved, previous: null })]) {
      db.query("UPDATE workspace_palettes SET value=? WHERE workspace_id=?").run(damaged, workspaceId);
      await expect(ui.call("palette.list", { workspaceId })).rejects.toThrow("unreadable");
      await expect(ui.call("palette.edit", { ...edit, expected: saved.revision })).rejects.toThrow("unreadable");
    }
    ui.subscribe(viewsTopic(workspaceId));
    await until(ui, "view without invalid palette", (model) => model.views.has(workspaceId));
    expect(ui.model.views.get(workspaceId)?.palette).toBeUndefined();
    await ui.call("workspaces.remove", { workspaceId });
    expect(db.query("SELECT COUNT(*) AS n FROM workspace_palettes WHERE workspace_id=?").get(workspaceId)).toEqual({
      n: 0,
    });
  } finally {
    db.close();
    raw.close();
    ui.close();
    await t.stop();
    removeDir(t);
  }
});
