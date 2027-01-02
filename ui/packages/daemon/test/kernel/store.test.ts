// Data of a newer omfp (DMN-1722): refused before anything of it is written, whichever part of the store is ahead.

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FEATURES } from "../../src/features/index.ts";
import { removeDir, type TestDaemon, testDaemon } from "./support.ts";

const dirs: TestDaemon[] = [];

afterEach(() => {
  for (const daemon of dirs.splice(0)) removeDir(daemon);
});

/** A data folder a daemon ran on and left, `change`d since. */
async function left(change: (db: Database) => void): Promise<TestDaemon> {
  const daemon = await testDaemon();
  dirs.push(daemon);
  await daemon.stop();
  const db = new Database(join(daemon.dataDir, "omfp.sqlite"));
  change(db);
  db.close();
  return daemon;
}

/** Every row of every table of a data folder's store. */
function rows(daemon: TestDaemon): string {
  const db = new Database(join(daemon.dataDir, "omfp.sqlite"), { readonly: true });
  const tables = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all();
  const all = tables.map(({ name }) => [name, db.query(`SELECT * FROM "${name}" ORDER BY rowid`).values()]);
  db.close();
  return JSON.stringify(all);
}

// spec: DMN-1722
test("with one later feature ahead, a daemon refuses the store before it writes a row of it", async () => {
  const daemon = await left((db) => {
    // What a start writes: a run and a job's run cut by an exit, which features recover before `views` is installed.
    db.run(
      "INSERT INTO threads (id, workspace_id, title, title_source, created_at, updated_at, position) SELECT '01T', id, 'cut', 'set', 1, 1, 0 FROM workspaces LIMIT 1",
    );
    db.run("INSERT INTO thread_runs (thread_id, started_at) VALUES ('01T', 1)");
    db.run("UPDATE feature_migrations SET applied = applied + 1 WHERE feature = 'views'");
  });
  // And a folder no daemon saw yet, which the kernel stores as it finds it.
  const added = join(daemon.dir, "gamma");
  mkdirSync(added);
  const before = rows(daemon);
  const start = (workspaces: string[]) => testDaemon({}, { ...daemon, workspaces });
  const refusal = await start([...daemon.workspaces, added]).then(
    async (wrong) => {
      await wrong.stop();
      return "started";
    },
    (error: unknown) => String(error),
  );
  expect(refusal).toContain(
    "this omfp is older than its data: `views` of the store is at step 3, and this omfp knows 2",
  );
  expect(rows(daemon)).toBe(before);
  // The same start on data it knows writes them all: what the refusal kept it from.
  const db = new Database(join(daemon.dataDir, "omfp.sqlite"));
  db.run("UPDATE feature_migrations SET applied = applied - 1 WHERE feature = 'views'");
  db.close();
  const known = rows(daemon);
  await (await start([...daemon.workspaces, added])).stop();
  expect(rows(daemon)).not.toBe(known);
});

// spec: DMN-1722
test("a part of the store this omfp does not know is left alone, and the daemon starts", async () => {
  const daemon = await left((db) => {
    db.run("INSERT INTO feature_migrations (feature, applied) VALUES ('removed_since', 7)");
  });
  await (await testDaemon({}, daemon)).stop();
  expect(rows(daemon)).toContain('["removed_since",7]');
});

// spec: DMN-1722
test("every feature that migrates declares its statements, so that the store can compare them as it opens", async () => {
  const daemon = await left(() => {});
  const db = new Database(join(daemon.dataDir, "omfp.sqlite"), { readonly: true });
  const ran = db
    .query<{ feature: string; applied: number }, []>("SELECT feature, applied FROM feature_migrations")
    .all()
    .filter(({ feature }) => feature !== "kernel");
  db.close();
  const declared = FEATURES.flatMap(({ migrations = {} }) =>
    Object.entries(migrations).map(([feature, statements]) => ({ feature, applied: statements.length })),
  );
  const byName = (a: { feature: string }, b: { feature: string }) => a.feature.localeCompare(b.feature);
  expect(ran.sort(byName)).toEqual(declared.sort(byName));
});
