/** A step-14 Pi store upgraded in place and then read by each supported generation (DMN-1774). */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { Store } from "../../src/kernel/store.ts";
import { removeDir, testDaemonPaths } from "./support.ts";

// spec: DMN-1774
test("old Pi rows keep their provenance and an older reader cannot treat independent sessions as Pi", () => {
  const paths = testDaemonPaths();
  const file = join(paths.dir, "omfp.sqlite");
  try {
    {
      using db = new Database(file);
      db.run("CREATE TABLE feature_migrations(feature TEXT PRIMARY KEY, applied INTEGER NOT NULL)");
      db.run("INSERT INTO feature_migrations VALUES('kernel',14)");
      db.run(`CREATE TABLE threads AS SELECT 'pi' id,'project' workspace_id,'notes' title,'set' title_source,
        NULL client,'{"kind":"user"}' created_by,1 created_at,2 updated_at,0 position,NULL archived_at,
        NULL interrupted_at,NULL forked_from,NULL parent_thread_id,0 read_only,0 depth,'[]' tools,0 ephemeral`);
    }
    const mixed = new Store(file);
    try {
      const [legacy] = mixed.threads();
      if (!legacy) throw new Error("The original Pi thread was lost during the upgrade.");
      expect(legacy).toMatchObject({ id: "pi", title: "notes", createdBy: { kind: "user" }, tools: [] });
      expect(legacy.harness).toBeUndefined();
      expect(legacy.swarmId).toBeUndefined();
      mixed.insertThread({ ...legacy, id: "other", swarmId: "managed" });
    } finally {
      mixed.close();
    }
    // Releases before DMN-1720 ignore a newer migration counter and unconditionally restore from threads.
    {
      using old = new Database(file, { readonly: true });
      expect(() => old.query("SELECT id, created_by, tools FROM threads ORDER BY created_at, id").all()).toThrow(
        /no such table: threads/,
      );
    }
    const updated = new Store(file);
    try {
      expect(updated.threads().map((row) => [row.id, row.swarmId])).toEqual([
        ["other", "managed"],
        ["pi", undefined],
      ]);
    } finally {
      updated.close();
    }
  } finally {
    removeDir(paths);
  }
});

// spec: DMN-1775, AGT-503
test("a damaged restriction never becomes an unrestricted thread or leaks its contents", () => {
  const store = new Store(":memory:");
  try {
    const row = {
      id: "source",
      workspaceId: "project",
      title: "",
      titleSource: "set",
      client: null,
      createdBy: { kind: "user" },
      createdAt: 1,
      updatedAt: 2,
      position: 0,
      archivedAt: null,
      interruptedAt: null,
      forkedFrom: { title: "", threadId: "earlier", entryId: null },
      parentThreadId: null,
      readOnly: false,
      depth: 0,
      tools: ["read"],
      ephemeral: false,
    } as const;
    expect(() =>
      store.insertThread({ ...row, forkedFrom: { ...row.forkedFrom, title: "x".repeat(16 * 1024 * 1024) } }),
    ).toThrow(/too large/);
    expect(store.threads()).toEqual([]);
    store.insertThread(row);
    const [saved] = store.threads();
    expect(saved).toEqual(row);
    expect(Object.isFrozen(saved?.tools)).toBe(true);
    expect(Object.isFrozen(saved?.forkedFrom)).toBe(true);
    for (const tools of ["null", "{}", '["*"]', '["read",3]', '["sensitive-value"]{']) {
      store.db.query("UPDATE agent_threads SET tools=?").run(tools);
      try {
        store.threads();
        throw new Error("An invalid restriction was accepted.");
      } catch (error) {
        expect(error).toMatchObject({ code: "internal", details: { field: "tool list" } });
        expect(String(error)).not.toContain("sensitive-value");
        expect(JSON.stringify(error)).not.toContain("sensitive-value");
      }
    }
    store.db.run("UPDATE agent_threads SET tools=NULL");
    expect(store.threads()[0]?.tools).toBeNull();
    store.db.query("UPDATE agent_threads SET forked_from=?").run('{"threadId":"sensitive-value","title":4}');
    expect(() => store.threads()).toThrow(/fork origin/);
    store.db.run("UPDATE agent_threads SET forked_from=NULL");
    store.db.query("UPDATE agent_threads SET created_by=?").run('{"kind":"sensitive-value"}');
    expect(() => store.threads()).toThrow(/creator/);
  } finally {
    store.close();
  }
});

// spec: DMN-1922
test("existing stores backfill thread and workspace positions once by most recent active chat", () => {
  const paths = testDaemonPaths();
  const file = join(paths.dir, "omfp.sqlite");
  try {
    // Seed a pre-upgrade store with oldest-first positions and remove recent_order so migration runs on reopen.
    const initial = new Store(file);
    try {
      const wsA = initial.workspace("wa", "/a", 1);
      const wsB = initial.workspace("wb", "/b", 2);
      const wsC = initial.workspace("wc", "/c", 3);
      initial.updateWorkspace({ id: wsA.id, name: "alpha", position: 0, removedAt: null });
      initial.updateWorkspace({ id: wsB.id, name: "beta", position: 1, removedAt: null });
      initial.updateWorkspace({ id: wsC.id, name: "gamma", position: 2, removedAt: null });
      const base = {
        title: "t",
        titleSource: "set" as const,
        client: null,
        createdBy: { kind: "user" as const },
        archivedAt: null,
        interruptedAt: null,
        forkedFrom: null,
        parentThreadId: null,
        readOnly: false,
        depth: 0,
        tools: null,
        ephemeral: false,
      };
      // alpha has oldest chat (updated 10) and a newer job thread (updated 999, which must not boost alpha).
      initial.insertThread({ ...base, id: "a1", workspaceId: "wa", createdAt: 1, updatedAt: 10, position: 0 });
      initial.insertThread({
        ...base,
        id: "a-job",
        workspaceId: "wa",
        createdBy: { kind: "job", job: "nightly" },
        createdAt: 2,
        updatedAt: 999,
        position: 1,
      });
      // beta has two chats: b1 (updated 20, pos 0) and b2 (updated 50, pos 1).
      initial.insertThread({ ...base, id: "b1", workspaceId: "wb", createdAt: 3, updatedAt: 20, position: 0 });
      initial.insertThread({ ...base, id: "b2", workspaceId: "wb", createdAt: 4, updatedAt: 50, position: 1 });
      // gamma has no chats.
      initial.db.query("DELETE FROM feature_migrations WHERE feature = 'recent_order'").run();
    } finally {
      initial.close();
    }

    const upgraded = new Store(file);
    try {
      const wsPos = (id: string) => upgraded.workspace(id, `/${id}`, 0).position;
      expect([wsPos("wb"), wsPos("wa"), wsPos("wc")]).toEqual([0, 1, 2]);
      const betaThreads = upgraded
        .threads()
        .filter((row) => row.workspaceId === "wb")
        .sort((x, y) => x.position - y.position)
        .map((row) => row.id);
      expect(betaThreads).toEqual(["b2", "b1"]);
      // Manual reorder persists across subsequent reopens (backfill does not re-run).
      upgraded.updateWorkspace({ id: "wa", name: "alpha", position: 0, removedAt: null });
      upgraded.updateWorkspace({ id: "wb", name: "beta", position: 1, removedAt: null });
    } finally {
      upgraded.close();
    }

    const reopened = new Store(file);
    try {
      expect([reopened.workspace("wa", "/a", 0).position, reopened.workspace("wb", "/b", 0).position]).toEqual([0, 1]);
    } finally {
      reopened.close();
    }
  } finally {
    removeDir(paths);
  }
});
