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
