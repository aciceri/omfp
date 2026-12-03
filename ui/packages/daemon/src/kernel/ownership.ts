/**
 * One daemon per data directory (DMN-936): before the daemon opens its store or lets a feature recover persistent state
 * (running jobs marked interrupted, …), it takes an exclusive lock on `<data>/daemon.lock` and keeps it until it stopped.
 * A second daemon on the same directory fails at once, changing nothing. The lock is SQLite's exclusive lock on that
 * file (an open `BEGIN EXCLUSIVE`): the operating system drops it with the process, so a crashed daemon leaves no stale
 * lock behind. The directory is the owner's only (`0700`, created so or tightened before anything opens): the store holds
 * prompts, job output and private keys.
 */

import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** A held claim on a data directory. */
export interface DataDirClaim {
  /** Gives the directory back; a second call does nothing. */
  release(): void;
}

/** Claims `dataDir` for this daemon; throws when another daemon (in this process or another) holds it. */
export function claimDataDir(dataDir: string): DataDirClaim {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // Also when it existed already (`main.ts` makes it under the user's umask, an older daemon left it open).
  chmodSync(dataDir, 0o700);
  const lock = new Database(join(dataDir, "daemon.lock"), { create: true });
  try {
    lock.run("PRAGMA locking_mode = EXCLUSIVE");
    lock.run("BEGIN EXCLUSIVE");
  } catch (error) {
    lock.close();
    const busy = error instanceof Error && /locked|busy/i.test(error.message);
    if (!busy) throw error;
    throw new Error(`the data directory ${dataDir} is in use by another omfp daemon`);
  }
  let held = true;
  return {
    release() {
      if (!held) return;
      held = false;
      lock.run("ROLLBACK");
      lock.close();
    },
  };
}
