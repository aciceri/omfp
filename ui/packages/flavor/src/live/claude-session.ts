/** Private, local storage of Claude web session cookies imported from the dedicated login browser (DMN-1608). */
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";

export type ClaudeSession = { cookie: string; expiresAt: number };

const MAX_FILE = 16 * 1024;
const authCookie = /^(sessionKey(?:V3)?(?:LC)?)=[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/;

function sessionOf(value: unknown): ClaudeSession {
  if (typeof value !== "object" || !value || !("cookie" in value) || !("expiresAt" in value)) {
    throw new Error("Invalid Claude session.");
  }
  const { cookie, expiresAt } = value;
  if (
    typeof cookie !== "string" ||
    cookie.length === 0 ||
    cookie.length > 12 * 1024 ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt < 0
  ) {
    throw new Error("Invalid Claude session.");
  }
  const parts = cookie.split("; ");
  if (
    !parts.every((part) => authCookie.test(part)) ||
    new Set(parts.map((part) => part.split("=", 1)[0])).size !== parts.length
  ) {
    throw new Error("Invalid Claude session.");
  }
  return { cookie, expiresAt };
}

const isMissing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const privateError = () => new Error("Claude session storage is not private or could not be opened.");

export function createClaudeSessionStore(dataDir: string, now = Date.now) {
  const dir = join(dataDir, "claude-session");
  const file = join(dir, "session.json");
  let memory: ClaudeSession | undefined;
  const owned = (uid: number) => process.getuid === undefined || process.getuid() === uid;

  async function checkDir(create: boolean): Promise<boolean> {
    try {
      if (create)
        await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
      const st = await lstat(dir);
      if (!st.isDirectory() || !owned(st.uid) || (st.mode & 0o077) !== 0) throw privateError();
      return true;
    } catch (error) {
      if (!create && isMissing(error)) return false;
      throw privateError();
    }
  }

  return {
    async read(): Promise<ClaudeSession | undefined> {
      if (!(await checkDir(false))) return undefined;
      if (memory) return memory.expiresAt === 0 || memory.expiresAt > now() ? { ...memory } : undefined;
      let text: string;
      try {
        const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const st = await handle.stat();
          if (!st.isFile() || !owned(st.uid) || (st.mode & 0o077) !== 0 || st.size > MAX_FILE) throw privateError();
          const buffer = Buffer.alloc(MAX_FILE + 1);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          if (bytesRead > MAX_FILE) throw privateError();
          text = buffer.toString("utf8", 0, bytesRead);
        } finally {
          await handle.close();
        }
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw privateError();
      }
      // Do not leak JSON parse errors: some engines quote the contents.
      try {
        const session = sessionOf(JSON.parse(text));
        if (session.expiresAt > now()) return session;
      } catch {
        throw new Error("Invalid saved Claude session. Run :claude-login again.");
      }
      return undefined;
    },
    async save(session: ClaudeSession): Promise<void> {
      const value = sessionOf(session);
      if (value.expiresAt !== 0 && value.expiresAt <= now()) return;
      await checkDir(true);
      const pending = join(dir, `${crypto.randomUUID()}.tmp`);
      try {
        if (value.expiresAt === 0) {
          await rm(file, { force: true });
          memory = value;
          return;
        }
        const handle = await open(pending, "wx", 0o600);
        try {
          await handle.writeFile(JSON.stringify(value));
        } finally {
          await handle.close();
        }
        await rename(pending, file);
        memory = undefined;
      } catch {
        throw privateError();
      } finally {
        await rm(pending, { force: true }).catch(() => undefined);
      }
    },
  };
}
