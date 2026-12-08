// Dedicated Chromium profile and private DevTools pipe for opt-in Claude login (DMN-1610).
// Keep the session header on the daemon side; never expose it to windows, tools or method results.

import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { chmod, lstat, mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Readable, Writable } from "node:stream";

const origin = "https://claude.ai";
const speechPaths = ["/api/ws/speech_to_text/voice_stream", "/api/ws/text_to_speech/text_stream"];
const cookieUrls = speechPaths.map((path) => `${origin}${path}`);
const sessionNames = ["sessionKey", "sessionKeyLC", "sessionKeyV3", "sessionKeyV3LC"];
const maxFrameBytes = 8 * 1024 * 1024;
const maxPending = 32;
const closed = () => new Error("Claude browser closed");
const invalid = () => new Error("Invalid Claude browser response");

export interface ClaudeBrowser {
  /** Bring up the dedicated tab; the user signs in normally, with no automated credential entry. */
  login(): Promise<void>;
  /** Read an existing login without launching Chrome; expiry is Unix milliseconds or zero for memory only. */
  readSession(): Promise<{ cookie: string; expiresAt: number } | undefined>;
  close(): Promise<void>;
}

export interface ClaudeBrowserOptions {
  /** Name on PATH or absolute path to the user-installed Chromium or Chrome executable. */
  binary: string;
  /** Absolute path to the trusted daemon data directory. Only its dedicated child is used for Chrome. */
  dataDir: string;
  timeoutMs?: number;
}

type ChromeChild = Pick<EventEmitter, "on"> & {
  stdio: readonly (Readable | Writable | null | undefined)[];
  kill(signal: NodeJS.Signals): boolean;
};
type ChromeSpawn = (
  binary: string,
  args: string[],
  options: { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"]; shell: false },
) => ChromeChild;

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue => (value && typeof value === "object" ? (value as RecordValue) : {});
const string = (value: unknown): string => (typeof value === "string" ? value : "");
function isClaudeUrl(value: unknown): boolean {
  const url = URL.parse(string(value));
  return url?.protocol === "https:" && url.origin === origin && !url.username && !url.password;
}

function waitForExit(exit: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void exit.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** A minimal Chrome DevTools transport. No browser data is logged or put in errors. */
function connect(child: ChromeChild, timeoutMs: number) {
  const outgoing = child.stdio[3];
  const incoming = child.stdio[4];
  if (!(outgoing instanceof Writable) || !(incoming instanceof Readable)) {
    // Register the error handler even on a failed spawn (Bun can omit unavailable stdio).
    child.on("error", () => {});
    child.kill("SIGTERM");
    throw new Error("Claude browser debugging pipe unavailable");
  }
  const write: Writable = outgoing;
  const read: Readable = incoming;
  let seq = 0;
  let failure: Error | undefined;
  let disposing: Promise<void> | undefined;
  const pending = new Map<number, (error?: Error, value?: RecordValue) => void>();
  const exit = Promise.withResolvers<void>();
  let exited = false;
  let size = 0;
  let chunks: Buffer[] = [];

  function fail(error: Error) {
    if (failure) return;
    failure = error;
    for (const settle of pending.values()) settle(error);
    chunks = [];
    size = 0;
    write.destroy();
    read.destroy();
  }

  const disconnected = () => fail(new Error("Claude browser disconnected"));
  function readFrames(chunk: Buffer) {
    for (let offset = 0; offset < chunk.length && !failure; ) {
      const end = chunk.indexOf(0, offset);
      const part = chunk.subarray(offset, end === -1 ? chunk.length : end);
      size += part.length;
      if (size > maxFrameBytes) {
        fail(invalid());
        return;
      }
      if (part.length) chunks.push(part);
      if (end === -1) return;
      offset = end + 1;
      if (size === 0) continue;
      let message: RecordValue;
      try {
        message = record(JSON.parse(Buffer.concat(chunks, size).toString("utf8")));
      } catch {
        fail(invalid());
        return;
      }
      chunks = [];
      size = 0;
      if (typeof message.id === "number") {
        pending.get(message.id)?.(
          message.error ? new Error("Claude browser command failed") : undefined,
          record(message.result),
        );
      } else if (typeof message.method !== "string") {
        fail(invalid());
      }
    }
  }
  read.on("data", readFrames);
  read.on("error", disconnected);
  read.on("close", disconnected);
  read.on("end", disconnected);
  write.on("error", disconnected);
  write.on("close", disconnected);
  child.on("error", () => fail(new Error("Could not launch the configured Claude browser")));
  child.on("exit", () => {
    exited = true;
    exit.resolve();
    disconnected();
  });

  function call(method: string, params: RecordValue = {}, sessionId?: string): Promise<RecordValue> {
    if (failure || disposing) return Promise.reject(failure ?? closed());
    if (pending.size >= maxPending) return Promise.reject(new Error("Claude browser is busy"));
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => pending.get(id)?.(new Error("Claude browser command timed out")), timeoutMs);
      pending.set(id, (error, result) => {
        clearTimeout(timer);
        pending.delete(id);
        if (error) reject(error);
        else resolve(result ?? {});
      });
      write.write(`${JSON.stringify({ id, method, params, sessionId })}\0`, (error) => {
        if (error) disconnected();
      });
    });
  }

  function stop(): Promise<void> {
    disposing ??= (async () => {
      for (const settle of pending.values()) settle(closed());
      const grace = Math.min(750, timeoutMs);
      if (!exited && !failure) {
        // Chrome may close its pipe without returning a Browser.close response.
        void call("Browser.close").catch(() => {});
        await waitForExit(exit.promise, grace);
      }
      if (!exited && child.kill("SIGTERM")) await waitForExit(exit.promise, grace);
      if (!exited && child.kill("SIGKILL")) await waitForExit(exit.promise, grace);
      fail(closed());
    })();
    return disposing;
  }

  return { call, stop, alive: () => !failure && !disposing };
}

function targets(reply: RecordValue): RecordValue[] {
  if (!Array.isArray(reply.targetInfos)) throw invalid();
  return reply.targetInfos.map(record).filter((entry) => entry.type === "page" && string(entry.targetId));
}

function pathMatches(cookiePath: string, requestPath: string): boolean {
  return (
    cookiePath.startsWith("/") &&
    (requestPath === cookiePath || requestPath.startsWith(cookiePath.endsWith("/") ? cookiePath : `${cookiePath}/`))
  );
}

/** CDP returns a union for the two URLs. Only project eligible auth cookies into the outgoing header. */
function sessionHeader(reply: RecordValue) {
  if (!Array.isArray(reply.cookies)) return undefined;
  const pairs = new Map<string, string>();
  const now = Date.now();
  let expiresAt = Infinity;
  for (const entry of reply.cookies) {
    const cookie = record(entry);
    const name = string(cookie.name);
    if (!sessionNames.includes(name)) continue;
    if (cookie.domain !== "claude.ai" && cookie.domain !== ".claude.ai") continue;
    if (!speechPaths.every((path) => pathMatches(string(cookie.path), path))) continue;
    if (
      cookie.secure !== true ||
      cookie.httpOnly !== true ||
      cookie.partitionKey !== undefined ||
      cookie.partitionKeyOpaque === true
    )
      continue;
    let expiry = 0;
    if (cookie.session !== true) {
      if (cookie.session !== false || typeof cookie.expires !== "number") continue;
      expiry = Math.floor(cookie.expires * 1000);
      if (!Number.isSafeInteger(expiry) || expiry <= now) continue;
    }
    const value = string(cookie.value);
    // RFC 6265 cookie-octet; notably excludes semicolon, whitespace, and header injection characters.
    if (!value || /[^\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]/.test(value)) continue;
    if (pairs.has(name)) return undefined; // Do not guess which value an ambiguous same-name cookie represents.
    pairs.set(name, `${name}=${value}`);
    expiresAt = Math.min(expiresAt, expiry);
  }
  if (!pairs.size) return undefined;
  return { cookie: sessionNames.flatMap((name) => pairs.get(name) ?? []).join("; "), expiresAt };
}

export function createClaudeBrowser(
  options: ClaudeBrowserOptions,
  { spawn: launch = spawn }: { spawn?: ChromeSpawn } = {},
): ClaudeBrowser {
  const { binary, dataDir, timeoutMs = 10_000 } = options;
  if (!binary.trim() || binary.includes("\0") || !isAbsolute(dataDir) || dataDir.includes("\0")) {
    throw new Error("Configure a Chrome binary and an absolute daemon data directory");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new Error("Invalid Claude browser timeout");
  }
  const profile = join(dataDir, "claude-browser");
  let connection: ReturnType<typeof connect> | undefined;
  let selection: ReturnType<typeof selectLoginTab> | undefined;
  let reading: ReturnType<typeof readExistingSession> | undefined;
  let chosen = "";
  let disposed: Promise<void> | undefined;

  async function selectLoginTab() {
    if (!connection?.alive()) {
      await connection?.stop();
      try {
        // The parent is supplied by the daemon. Reject symlinks, non-directories and non-owned profile paths.
        await mkdir(profile, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
        const info = await lstat(profile);
        if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw invalid();
        await chmod(profile, 0o700);
      } catch {
        throw new Error("Could not prepare the private Claude browser profile");
      }
      if (disposed) throw closed();
      let child: ChromeChild;
      try {
        child = launch(
          binary,
          [
            "--remote-debugging-pipe",
            `--user-data-dir=${profile}`,
            "--no-first-run",
            "--no-default-browser-check",
            "--no-startup-window",
          ],
          { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], shell: false },
        );
      } catch {
        throw new Error("Could not launch the configured Claude browser");
      }
      connection = connect(child, timeoutMs);
      chosen = "";
    }
    const wire = connection;
    const pages = targets(await wire.call("Target.getTargets"));
    if (disposed) throw closed();
    // Keep an already-selected tab even if it is now at a sign-in provider. Never navigate it away.
    const page =
      pages.find((candidate) => candidate.targetId === chosen) ?? pages.find((candidate) => isClaudeUrl(candidate.url));
    if (page) {
      chosen = string(page.targetId);
      return { wire, targetId: chosen };
    }
    // Creating a fresh tab is safe for a persistent authenticated profile; Claude handles login if needed.
    const created = await wire.call("Target.createTarget", { url: `${origin}/` });
    chosen = string(created.targetId);
    if (!chosen) throw invalid();
    return { wire, targetId: chosen };
  }

  async function readExistingSession() {
    const wire = connection;
    const targetId = chosen;
    if (disposed || !wire?.alive() || !targetId) return undefined;
    try {
      const pages = targets(await wire.call("Target.getTargets"));
      if (disposed || !pages.some((page) => page.targetId === targetId && isClaudeUrl(page.url))) return undefined;
      const attached = await wire.call("Target.attachToTarget", { targetId, flatten: true });
      const sessionId = string(attached.sessionId);
      if (!sessionId) return undefined;
      let session: ReturnType<typeof sessionHeader>;
      try {
        session = sessionHeader(await wire.call("Network.getCookies", { urls: cookieUrls }, sessionId));
      } finally {
        await wire.call("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
      return !disposed && wire.alive() ? session : undefined;
    } catch {
      // Closing Chrome or failing to read the cookie jar never launches a browser or surfaces CDP data.
      return undefined;
    }
  }

  return {
    async login() {
      if (disposed) throw closed();
      selection ??= selectLoginTab().finally(() => {
        selection = undefined;
      });
      const { targetId, wire } = await selection;
      await wire.call("Target.activateTarget", { targetId });
    },
    readSession() {
      reading ??= readExistingSession().finally(() => {
        reading = undefined;
      });
      return reading;
    },
    close() {
      disposed ??= connection?.stop() ?? Promise.resolve();
      return disposed;
    },
  };
}
