/**
 * pi's own logins (PRT-136, PRT-137, DMN-941, DMN-942): `auth.importable` lists the providers standalone pi holds a
 * credential for in `~/.pi/agent/auth.json`, and `auth.import` copies them into omfp's `auth.json`. pi's file is read
 * once, never written, created or locked; no secret leaves the daemon.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Credential } from "@earendil-works/pi-ai";
import type { OmpLogins } from "@omfp/protocol";
import { RpcFailure } from "../../rpc.ts";

/** Standalone pi's credentials file, under the user's home (`$HOME`). */
export function piAuthFile(): string {
  return join(process.env.HOME ?? homedir(), ".pi", "agent", "auth.json");
}

/** pi's credentials by provider; `{}` without the file; `omp_error` when it cannot be read. */
function readPiLogins(): Record<string, Credential> {
  let text: string;
  try {
    text = readFileSync(piAuthFile(), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
    throw unreadable(error);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw unreadable(error);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw unreadable("not a JSON object");
  const logins: Record<string, Credential> = {};
  for (const [providerId, credential] of Object.entries(parsed)) {
    if (typeof credential !== "object" || credential === null || !("type" in credential)) continue;
    // pi's own file: a typed entry is one of pi's credentials (others, e.g. future kinds, are left out).
    if (credential.type === "oauth" || credential.type === "api_key") logins[providerId] = credential as Credential;
  }
  return logins;
}

function unreadable(reason: unknown): RpcFailure {
  const why = reason instanceof Error ? reason.message : String(reason);
  return new RpcFailure("omp_error", `standalone pi's login store cannot be read: ${why}`);
}

function listed(logins: Record<string, Credential>): OmpLogins {
  return {
    providers: Object.entries(logins).map(([providerId, credential]) => ({
      providerId,
      oauth: credential.type === "oauth",
    })),
  };
}

/** `auth.importable`: pi's logins, without their secrets. */
export function importableLogins(): OmpLogins {
  return listed(readPiLogins());
}

/** `auth.import`: copies pi's logins into `authFile`, replacing omfp's credential of the same provider. */
export async function importLogins(authFile: string): Promise<OmpLogins> {
  const logins = readPiLogins();
  if (Object.keys(logins).length > 0) {
    await withAuthLock(authFile, () => {
      const current: unknown = JSON.parse(readFileSync(authFile, "utf8"));
      const merged = { ...(typeof current === "object" && current !== null ? current : {}), ...logins };
      writeFileSync(authFile, JSON.stringify(merged, null, 2), { mode: 0o600 });
    });
  }
  return listed(logins);
}

/** How long a lock of pi's `auth.json` may be held before it is stale (pi's own value). */
const LOCK_STALE_MS = 30_000;

/**
 * Runs `write` holding the lock pi's `AuthStorage` takes around every write of `authFile` (proper-lockfile's: the
 * directory `<real path>.lock`), so a thread host refreshing a token at the same time loses nothing. pi does not export
 * its storage class, so the lock is taken here the way proper-lockfile takes it.
 */
async function withAuthLock(authFile: string, write: () => void): Promise<void> {
  if (!existsSync(authFile)) {
    mkdirSync(dirname(authFile), { recursive: true, mode: 0o700 });
    writeFileSync(authFile, "{}", { mode: 0o600 });
  }
  const lock = `${realpathSync(authFile)}.lock`;
  const deadline = Date.now() + LOCK_STALE_MS;
  for (let delay = 10; ; delay = Math.min(delay * 2, 1_000)) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
        rmdirSync(lock);
        continue;
      }
      if (Date.now() > deadline) throw new RpcFailure("omp_error", `${authFile} stays locked`);
      await Bun.sleep(delay);
    }
  }
  try {
    write();
  } finally {
    rmdirSync(lock);
  }
}
