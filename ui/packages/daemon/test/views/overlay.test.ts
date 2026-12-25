/** The same declarations and history belong to a workspace across humans, tools, restarts and Git readers. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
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
const panel = { id: "build", title: "Build", rows: [{ label: "Mac", value: "Passing", tone: "good" }] } as const;
const apply = { kind: "apply", layer: { version: 1, actions: [action], panels: [panel] } } as const;
function git(dir: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "--git-dir", dir, ...args], {
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (r.exitCode !== 0) throw new Error(`Cannot verify the test repository. ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

// spec: DMN-1818, DMN-1819, PRT-657
test("one preview becomes one atomic revision for both a panel and a command, in private Git and all windows", async () => {
  let t = await testDaemon();
  let ui = client(t.daemon);
  try {
    const [a, b] = (await ui.call("workspaces.list", {})).workspaces;
    if (!a || !b) throw new Error("Missing test workspaces");
    const workspaceId = a.id;
    ui.subscribe(viewsTopic(workspaceId));
    await until(ui, "view ready", (m) => m.views.has(workspaceId));
    const inspect = () => ui.call("overlay.inspect", { workspaceId });
    const seed = await inspect();
    expect(seed.document).toEqual({ version: 1, actions: [], panels: [] });
    expect(seed.selected).toMatchObject({ revision: seed.head, parent: null, actor: { kind: "seed" } });
    expect(seed.history).toHaveLength(1);
    expect(seed.repository.kind).toBe("synced");
    const dir = join(t.dataDir, seed.repository.path);
    expect(lstatSync(dir).mode & 0o077).toBe(0);
    expect(existsSync(join(t.workspaces[0] ?? "", ".git"))).toBe(false);
    expect(git(dir, "rev-list", "--count", "HEAD")).toBe("1");
    const request = { workspaceId, expected: seed.head, change: apply, summary: "Track the build" };
    const preview = await ui.call("overlay.preview", request);
    expect(preview.changes).toEqual([
      { kind: "action", id: action.id, after: action },
      { kind: "panel", id: panel.id, after: panel },
    ]);
    expect(await inspect()).toEqual(seed);
    const attempts = await Promise.allSettled([ui.call("overlay.edit", request), ui.call("overlay.edit", request)]);
    expect(attempts.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const current = await inspect();
    expect(current.document).toEqual(preview.document);
    expect(current.changes).toEqual(preview.changes);
    expect(current.selected).toMatchObject({
      parent: seed.head,
      revision: current.head,
      actor: { kind: "window" },
      summary: request.summary,
    });
    expect(current.history).toHaveLength(2);
    expect((await ui.call("palette.list", { workspaceId })).actions).toEqual([action]);
    await until(
      ui,
      "panel and command delivered together",
      (m) =>
        m.views.get(workspaceId)?.overlay?.revision === current.head &&
        m.views.get(workspaceId)?.palette?.revision === current.head,
    );
    expect(ui.model.views.get(workspaceId)?.overlay?.panels).toEqual([panel]);
    expect((await ui.call("overlay.inspect", { workspaceId: b.id })).document).toEqual(seed.document);
    expect(git(dir, "rev-list", "--count", "HEAD")).toBe("2");
    expect(git(dir, "ls-tree", "--name-only", "HEAD").split("\n")).toEqual(["overlay.json", "revision.json"]);
    expect(JSON.parse(git(dir, "show", "HEAD:overlay.json"))).toEqual(current.document);
    expect(JSON.parse(git(dir, "show", "HEAD:revision.json"))).toEqual(current.selected);
    expect(git(dir, "remote")).toBe("");
    expect(git(dir, "fsck", "--strict")).toBe("");
    expect(current.repository).toMatchObject({ kind: "synced", commit: git(dir, "rev-parse", "HEAD") });
    ui.close();
    await t.stop();
    t = await testDaemon({}, t);
    ui = client(t.daemon);
    expect(await inspect()).toEqual(current);
    ui.subscribe(viewsTopic(workspaceId));
    await until(ui, "restored overlay", (m) => m.views.get(workspaceId)?.overlay?.revision === current.head);
    expect(ui.model.views.get(workspaceId)?.overlay?.panels).toEqual([panel]);
  } finally {
    ui.close();
    await t.stop();
    removeDir(t);
  }
}, 15000);

// spec: DMN-1820, DMN-1821
test("Step back adds an inverse, preserving unrelated edits and rejecting later touches even after their values return", async () => {
  const t = await testDaemon();
  const ui = client(t.daemon);
  try {
    const workspaceId = (await ui.call("workspaces.list", {})).workspaces[0]?.id;
    if (!workspaceId) throw new Error("Missing test workspace");
    const inspect = () => ui.call("overlay.inspect", { workspaceId });
    const seed = await inspect();
    const item = await ui.call("overlay.edit", { workspaceId, expected: seed.head, change: apply });
    const another = { id: "help", title: "Help", command: "help" };
    const newer = await ui.call("palette.edit", {
      workspaceId,
      expected: item.head,
      change: { kind: "put", action: another },
    });
    const after = await inspect();
    expect(after.head).toBe(newer.revision);
    expect(after.selected.parent).toBe(item.head);
    const back = { kind: "revert", revision: item.head } as const;
    const inverse = await ui.call("overlay.edit", { workspaceId, expected: after.head, change: back });
    expect(inverse.document).toEqual({ version: 1, actions: [another], panels: [] });
    expect(inverse.selected).toMatchObject({ parent: after.head, reverts: item.head });
    expect(inverse.changes).toEqual([
      { kind: "action", id: action.id, before: action },
      { kind: "panel", id: panel.id, before: panel },
    ]);
    const actual = await ui.call("overlay.inspect", { workspaceId, revision: item.head });
    expect(actual.document).toEqual(item.document);
    expect(actual.head).toBe(inverse.head);
    const again = await ui.call("overlay.edit", {
      workspaceId,
      expected: inverse.head,
      change: { kind: "revert", revision: inverse.head },
    });
    expect(again.document).toEqual(after.document);
    for (const method of ["overlay.preview", "overlay.edit"] as const) {
      await expect(ui.call(method, { workspaceId, expected: again.head, change: back })).rejects.toThrow(
        /changed (again|later)|newer edit/i,
      );
    }
    expect(await inspect()).toEqual(again);
    const undo = await ui.call("palette.edit", { workspaceId, expected: again.head, change: { kind: "undo" } });
    expect(undo.actions).toEqual([another]);
    expect((await inspect()).document.panels).toEqual([panel]);
  } finally {
    ui.close();
    await t.stop();
    removeDir(t);
  }
});

// spec: DMN-1820, PRT-657
test("unknown versions, omitted scope, invalid removals, stale changes and collisions have no effect", async () => {
  const t = await testDaemon();
  const ui = client(t.daemon);
  try {
    const [a, b] = (await ui.call("workspaces.list", {})).workspaces;
    if (!a || !b) throw new Error("Missing test workspace");
    const workspaceId = a.id;
    const empty = await ui.call("overlay.inspect", { workspaceId });
    const other = await ui.call("overlay.inspect", { workspaceId: b.id });
    const result = await ui.call("overlay.edit", { workspaceId, expected: empty.head, change: apply });
    const base = { workspaceId, expected: result.head, change: apply };
    const edit = (data: unknown) => ui.call("overlay.edit", data as never);
    for (const raw of [
      { expected: result.head, change: apply },
      { workspaceId, change: apply },
      { ...base, actor: "seed" },
      { ...base, change: { kind: "reset" } },
      ...[
        { version: 2, panels: [panel] },
        { version: 1, panels: [panel, panel] },
        { version: 1, actions: [action], removeActions: ["night"] },
        { version: 1, panels: [{ ...panel, source: "danger" }] },
        { version: 1, panels: [{ ...panel, id: "../outside" }] },
        { version: 1, panels: [{ ...panel, rows: [{ label: "key", value: "x".repeat(4096) }] }] },
        { version: 1, panels: [{ ...panel, title: "bad\nline" }] },
        { version: 1, removePanels: [] },
        { version: 1, removeActions: ["night", "night"] },
        { version: 1, code: "do not execute" },
        { version: 1, actions: [{ ...action, command: "quick.night" }] },
      ].map((layer) => ({ ...base, change: { kind: "apply", layer } })),
    ]) {
      await expect(edit(raw)).rejects.toThrow(/invalid overlay/i);
    }
    await expect(edit({ ...base, expected: empty.head })).rejects.toThrow(/changed/i);
    await expect(edit({ ...base, change: { kind: "revert", revision: empty.head } })).rejects.toThrow(/initial|seed/i);
    await expect(edit({ ...base, change: { kind: "revert", revision: other.head } })).rejects.toThrow(
      /no revision|unknown revision|not found/i,
    );
    await expect(
      edit({ ...base, change: { kind: "apply", layer: { version: 1, removePanels: ["unknown"] } } }),
    ).rejects.toThrow(/no panel|unknown panel|not found/i);
    await expect(
      edit({
        ...base,
        change: {
          kind: "apply",
          layer: { version: 1, actions: [{ ...action, id: "collision" }], removePanels: ["build"] },
        },
      }),
    ).rejects.toThrow(/shortcut/i);
    await expect(edit(base)).rejects.toThrow(/no changes|already/i);
    expect(await ui.call("overlay.inspect", { workspaceId })).toEqual(result);
  } finally {
    ui.close();
    await t.stop();
    removeDir(t);
  }
}, 15000);

// spec: DMN-1819
test("a missing copy rebuilds from the journal, a redirected path stays untouched and a reader's separate work survives", async () => {
  const t = await testDaemon();
  const ui = client(t.daemon);
  try {
    const workspaceId = (await ui.call("workspaces.list", {})).workspaces[0]?.id;
    if (!workspaceId) throw new Error("Missing test workspace");
    const inspect = () => ui.call("overlay.inspect", { workspaceId });
    const first = await inspect();
    const item = await ui.call("overlay.edit", {
      workspaceId,
      expected: first.head,
      summary: "Réparer 🌲",
      change: apply,
    });
    const dir = join(t.dataDir, item.repository.path);
    const initial = git(dir, "rev-parse", "HEAD");
    renameSync(dir, `${dir}.saved`);
    symlinkSync(join(t.dir, "outside"), dir);
    const unavailable = await inspect();
    expect(unavailable.repository).toMatchObject({ kind: "pending", reason: "unavailable" });
    expect(existsSync(join(t.dir, "outside", "HEAD"))).toBe(false);
    unlinkSync(dir);
    expect(await inspect()).toEqual(item);
    expect(git(dir, "rev-parse", "HEAD")).toBe(initial);
    const branch = git(
      dir,
      "-c",
      "user.name=Reader",
      "-c",
      "user.email=reader@localhost",
      "commit-tree",
      "HEAD^{tree}",
      "-p",
      "HEAD",
      "-m",
      "Independent",
    );
    git(dir, "update-ref", "refs/heads/main", branch, initial);
    const updated = await ui.call("overlay.edit", {
      workspaceId,
      expected: item.head,
      change: { kind: "apply", layer: { version: 1, removePanels: ["build"] } },
    });
    expect(updated.repository).toMatchObject({ kind: "pending", reason: "diverged" });
    expect(updated.document.panels).toEqual([]);
    expect(git(dir, "rev-parse", "HEAD")).toBe(branch);
    const palette = await ui.call("palette.list", { workspaceId });
    expect(palette.revision).toBe(item.head);
    expect(palette.actions).toEqual([action]);
    git(dir, "update-ref", "refs/heads/reader", branch);
    git(dir, "update-ref", "refs/heads/main", initial, branch);
    const recovered = await inspect();
    expect(recovered.repository.kind).toBe("synced");
    expect(git(dir, "rev-parse", "reader")).toBe(branch);
    expect(git(dir, "rev-list", "--count", "HEAD")).toBe("3");
    expect(JSON.parse(git(dir, "show", "HEAD:revision.json"))).toEqual(updated.selected);
  } finally {
    ui.close();
    await t.stop();
    removeDir(t);
  }
}, 20000);

// spec: DMN-1821
test("bootstrap adopts existing commands once, a legacy edit survives, history pages stay stable and removal detaches it", async () => {
  const t = await testDaemon();
  const ui = client(t.daemon);
  const db = new Database(join(t.dataDir, "omfp.sqlite"));
  try {
    const workspaceId = (await ui.call("workspaces.list", {})).workspaces[0]?.id;
    if (!workspaceId) throw new Error("Missing test workspace");
    const inspect = () => ui.call("overlay.inspect", { workspaceId });
    const legacy = (revision: string, title: string) =>
      db
        .query("INSERT OR REPLACE INTO workspace_palettes VALUES (?,?)")
        .run(
          workspaceId,
          JSON.stringify({ current: { revision, actions: [{ ...action, title }], canUndo: true }, previous: [] }),
        );
    legacy("01H0000000000000000000000A", "Original");
    const seed = await inspect();
    expect(seed.document.actions[0]?.title).toBe("Original");
    const first = await ui.call("overlay.edit", {
      workspaceId,
      expected: seed.head,
      change: { kind: "apply", layer: { version: 1, panels: [panel] } },
    });
    expect(first.document.actions).toEqual(seed.document.actions);
    legacy("01H0000000000000000000000B", "On a previous version");
    let state = await inspect();
    expect(state.history).toHaveLength(3);
    expect(state.selected.actor).toEqual({ kind: "legacy" });
    expect(state.document.actions[0]?.title).toBe("On a previous version");
    expect(state.document.panels).toEqual([panel]);
    const dir = join(t.dataDir, state.repository.path);
    // A reader's competing tip holds the copy back across several journal edits.
    const alternate = git(
      dir,
      "-c",
      "user.name=Reader",
      "-c",
      "user.email=reader@localhost",
      "commit-tree",
      "HEAD^{tree}",
      "-m",
      "Alternative",
    );
    git(dir, "update-ref", "refs/heads/main", alternate);
    for (let i = 0; i < 11; i++)
      state = await ui.call("overlay.edit", {
        workspaceId,
        expected: state.head,
        change: { kind: "apply", layer: { version: 1, panels: [{ ...panel, title: `Check ${i}` }] } },
      });
    expect(state.history.length).toBe(10);
    const cursor = state.before;
    if (!cursor) throw new Error("Expected a second page");
    const last = await ui.call("overlay.inspect", { workspaceId, before: cursor });
    expect(last.history).toHaveLength(4);
    expect(last.before).toBeUndefined();
    expect(last.history.at(-1)).toEqual(seed.selected);
    expect(state.history.at(-1)?.parent).toBe(last.history[0]?.revision);
    await ui.call("workspaces.remove", { workspaceId });
    await expect(inspect()).rejects.toThrow();
    for (const table of ["overlay_history", "overlay_last"])
      expect(db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id=?`).get(workspaceId)).toEqual({
        n: 0,
      });
  } finally {
    db.close();
    ui.close();
    await t.stop();
    removeDir(t);
  }
}, 20000);

// spec: DMN-1822
test("overlapping readers and writers get Git receipts for their own heads", async () => {
  const t = await testDaemon();
  const ui = client(t.daemon);
  try {
    const workspaceId = (await ui.call("workspaces.list", {})).workspaces[0]?.id;
    if (!workspaceId) throw new Error("Missing test workspace");
    const inspect = () => ui.call("overlay.inspect", { workspaceId });
    const seed = await inspect();
    const [before, write, after] = await Promise.all([
      inspect(),
      ui.call("overlay.edit", { workspaceId, expected: seed.head, change: apply }),
      inspect(),
    ]);
    expect(before.head).toBe(seed.head);
    expect(write.head).not.toBe(seed.head);
    expect(after.head).toBe(write.head);
    for (const { repository, head, document } of [before, write, after]) {
      if (repository.kind !== "synced") throw new Error("The shared Git copy should be ready after two revisions.");
      const dir = join(t.dataDir, repository.path);
      expect(JSON.parse(git(dir, "show", `${repository.commit}:revision.json`))).toMatchObject({ revision: head });
      expect(JSON.parse(git(dir, "show", `${repository.commit}:overlay.json`))).toEqual(document);
    }
  } finally {
    ui.close();
    await t.stop();
    removeDir(t);
  }
});

// spec: DMN-1822
test("an interrupted bootstrap catches up 80 edits across bounded publications and short pages", async () => {
  const t = await testDaemon();
  const ui = client(t.daemon);
  try {
    const workspaceId = (await ui.call("workspaces.list", {})).workspaces[0]?.id;
    if (!workspaceId) throw new Error("Missing test workspace");
    const inspect = () => ui.call("overlay.inspect", { workspaceId });
    let state = await inspect();
    const seed = state.head;
    const dir = join(t.dataDir, state.repository.path);
    renameSync(dir, `${dir}.saved`);
    symlinkSync(join(t.dir, "unavailable"), dir);
    for (let i = 1; i <= 80; i++) {
      state = await ui.call("overlay.edit", {
        workspaceId,
        expected: state.head,
        change: { kind: "apply", layer: { version: 1, panels: [{ ...panel, title: `Attempt ${i}` }] } },
      });
      expect(state.repository).toMatchObject({ kind: "pending", reason: "unavailable" });
    }
    unlinkSync(dir);
    mkdirSync(dir, { mode: 0o700 });
    const partial = await inspect();
    expect(partial.repository).toMatchObject({ kind: "pending", reason: "busy" });
    expect(git(dir, "rev-list", "--count", "HEAD")).toBe("64");
    let page = await inspect();
    expect(page.head).toBe(state.head);
    expect(page.document).toEqual(state.document);
    expect(page.repository).toMatchObject({ kind: "synced", commit: git(dir, "rev-parse", "HEAD") });
    expect(git(dir, "rev-list", "--count", "HEAD")).toBe("81");
    expect(git(dir, "fsck", "--strict")).toBe("");
    const revisions = page.history.map((r) => r.revision);
    while (page.before && revisions.length <= 81) {
      expect(page.history.length).toBe(10);
      page = await ui.call("overlay.inspect", { workspaceId, before: page.before });
      revisions.push(...page.history.map((r) => r.revision));
    }
    expect(revisions).toHaveLength(81);
    expect(new Set(revisions).size).toBe(81);
    expect(revisions.at(-1)).toBe(seed);
  } finally {
    ui.close();
    await t.stop();
    removeDir(t);
  }
}, 20000);

// spec: DMN-1818, PRT-657
test("cross-workspace inspection, preview and edits are refused even through raw host calls", async () => {
  const t = await testDaemon();
  const ui = client(t.daemon);
  const raw = await RawSocket.ready(t.daemon);
  try {
    const [a, b] = (await ui.call("workspaces.list", {})).workspaces;
    if (!a || !b) throw new Error("Missing test workspaces");
    const workspaceId = a.id;
    const seed = await ui.call("overlay.inspect", { workspaceId });
    for (const method of ["overlay.inspect", "overlay.preview", "overlay.edit"]) {
      const params =
        method === "overlay.inspect" ? { workspaceId } : { workspaceId, expected: seed.head, change: apply };
      expect(
        await raw.request("workspace.call", { workspaceId: b.id, method: "kernel", params: { method, params } }),
      ).toMatchObject({
        ok: false,
        error: { code: "unauthorized", message: expect.stringContaining("caller's workspace") },
      });
    }
    expect(await ui.call("overlay.inspect", { workspaceId })).toEqual(seed);
  } finally {
    raw.close();
    ui.close();
    await t.stop();
    removeDir(t);
  }
});

// spec: DMN-1817, UI-1987
test("workspace overlay persists insert-mode composer Enter chord rebindings", async () => {
  const t = await testDaemon();
  const ui = client(t.daemon);
  try {
    const workspaceId = (await ui.call("workspaces.list", {})).workspaces[0]?.id;
    if (!workspaceId) throw new Error("Missing test workspace");
    const initial = await ui.call("overlay.inspect", { workspaceId });
    const layer = {
      version: 1 as const,
      actions: [
        {
          id: "composer-newline",
          title: "Insert newline",
          command: "composer.newline",
          shortcuts: [{ mode: "insert" as const, keys: "Shift-Enter", replaces: "composer.queue" }],
        },
        {
          id: "composer-queue",
          title: "Queue follow-up",
          command: "composer.queue",
          shortcuts: [{ mode: "insert" as const, keys: "Ctrl-Shift-Enter" }],
        },
      ],
    };
    const preview = await ui.call("overlay.preview", {
      workspaceId,
      expected: initial.head,
      summary: "Rebind Shift+Enter to newline and Ctrl+Shift+Enter to queue",
      change: { kind: "apply", layer },
    });
    expect(preview.document.actions).toEqual(layer.actions);
    const saved = await ui.call("overlay.edit", {
      workspaceId,
      expected: initial.head,
      summary: "Rebind Shift+Enter to newline and Ctrl+Shift+Enter to queue",
      change: { kind: "apply", layer },
    });
    expect(saved.document.actions).toEqual(layer.actions);
  } finally {
    ui.close();
    await t.stop();
    removeDir(t);
  }
});
