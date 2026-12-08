// Local-only, dedicated Chromium profile and private DevTools pipe for Claude (DMN-1605).
// Never expose this interface to windows, tools, or method calls with caller-supplied JavaScript.

import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { chmod, lstat, mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Readable, Writable } from "node:stream";

const origin = "https://claude.ai";
const loginRoute = /^\/login\/?$/;
const maxFrameBytes = 8 * 1024 * 1024;
const maxPending = 32;
const maxEvaluations = 4;
const closed = () => new Error("Claude browser closed");
const invalid = () => new Error("Invalid Claude browser response");
const unavailable = () => new Error("Claude page is not ready; finish signing in in the dedicated browser");

/** The browser confirmed that the top-level Claude page is on its login route. */
export class ClaudeLoginRequired extends Error {
  override name = "ClaudeLoginRequired";

  constructor() {
    super("Sign in to Claude in the dedicated browser");
  }
}

export interface ClaudeBrowser {
  open(): Promise<void>;
  ensure(): Promise<void>;
  /** Evaluate a trusted, possibly asynchronous expression and return its by-value result. */
  eval<T = unknown>(source: string): Promise<T>;
  /** Bring up the dedicated tab; the user signs in normally, with no automated credential entry. */
  login(): Promise<void>;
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
  const events = new Map<string, (message: RecordValue) => void>();
  const exit = Promise.withResolvers<void>();
  let exited = false;
  let size = 0;
  let chunks: Buffer[] = [];

  function fail(error: Error) {
    if (failure) return;
    failure = error;
    for (const settle of pending.values()) settle(error);
    events.clear();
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
      } else if (typeof message.method === "string") {
        events.get(string(message.sessionId))?.(message);
      } else {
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
      events.clear();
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

  return { call, stop, events, alive: () => !failure && !disposing };
}

function targets(reply: RecordValue): RecordValue[] {
  if (!Array.isArray(reply.targetInfos)) throw invalid();
  return reply.targetInfos.map(record).filter((entry) => entry.type === "page" && string(entry.targetId));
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
  let selection: Promise<{ targetId: string; url: string; wire: ReturnType<typeof connect> }> | undefined;
  let chosen = "";
  let disposed: Promise<void> | undefined;
  let evaluations = 0;

  async function select() {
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
      return { wire, targetId: chosen, url: string(page.url) };
    }
    // Creating a fresh tab is safe for a persistent authenticated profile; Claude handles login if needed.
    const created = await wire.call("Target.createTarget", { url: `${origin}/` });
    chosen = string(created.targetId);
    if (!chosen) throw invalid();
    return { wire, targetId: chosen, url: origin };
  }

  function tab() {
    if (disposed) return Promise.reject(closed());
    selection ??= select().finally(() => {
      selection = undefined;
    });
    return selection;
  }

  async function ensure() {
    await tab();
  }

  return {
    open: ensure,
    ensure,
    async eval<T>(source: string): Promise<T> {
      if (!source.trim() || Buffer.byteLength(source) > 1024 * 1024)
        throw new Error("Invalid Claude browser expression");
      if (evaluations >= maxEvaluations) throw new Error("Claude browser is busy");
      evaluations++;
      try {
        const { targetId, url, wire } = await tab();
        if (!isClaudeUrl(url)) throw unavailable();
        const attached = await wire.call("Target.attachToTarget", { targetId, flatten: true });
        const sessionId = string(attached.sessionId);
        if (!sessionId) throw invalid();
        try {
          const contexts = new Map<string, { uniqueId: string; origin: string }>();
          wire.events.set(sessionId, ({ method, params }) => {
            const event = record(params);
            if (method === "Runtime.executionContextsCleared") contexts.clear();
            if (method === "Runtime.executionContextDestroyed") {
              for (const [frameId, context] of contexts) {
                if (context.uniqueId === event.executionContextUniqueId) contexts.delete(frameId);
              }
            }
            if (method === "Runtime.executionContextCreated") {
              const context = record(event.context);
              const aux = record(context.auxData);
              if (aux.isDefault === true && typeof aux.frameId === "string" && typeof context.uniqueId === "string") {
                if (contexts.size < 256 || contexts.has(aux.frameId)) {
                  contexts.set(aux.frameId, { uniqueId: context.uniqueId, origin: string(context.origin) });
                }
              }
            }
          });
          await wire.call("Runtime.enable", {}, sessionId);
          const frameTree = await wire.call("Page.getFrameTree", {}, sessionId);
          const frame = record(record(frameTree.frameTree).frame);
          const context = contexts.get(string(frame.id));
          if (!isClaudeUrl(frame.url) || frame.securityOrigin !== origin || context?.origin !== origin)
            throw unavailable();
          if (loginRoute.test(URL.parse(string(frame.url))?.pathname ?? "")) throw new ClaudeLoginRequired();
          // Pin the unique context (unlike the numeric id it cannot be reused after a cross-process navigation).
          // Even if the target changes between CDP calls, supplied code only runs in an exact-origin top-level page.
          const expression = `(async () => {
            if (window !== window.top || location.origin !== ${JSON.stringify(origin)}) return { allowed: false };
            if (${loginRoute}.test(location.pathname)) return { login: true };
            return { allowed: true, value: await (\n${source}\n) };
          })()`;
          const result = await wire.call(
            "Runtime.evaluate",
            {
              expression,
              uniqueContextId: context.uniqueId,
              awaitPromise: true,
              returnByValue: true,
              timeout: timeoutMs,
            },
            sessionId,
          );
          if (result.exceptionDetails) throw new Error("Claude browser expression failed");
          const envelope = record(record(result.result).value);
          if (envelope.login === true) throw new ClaudeLoginRequired();
          if (envelope.allowed !== true) throw unavailable();
          return envelope.value as T;
        } finally {
          wire.events.delete(sessionId);
          await wire.call("Target.detachFromTarget", { sessionId }).catch(() => {});
        }
      } finally {
        evaluations--;
      }
    },
    async login() {
      const { targetId, wire } = await tab();
      await wire.call("Target.activateTarget", { targetId });
    },
    close() {
      disposed ??= connection?.stop() ?? Promise.resolve();
      return disposed;
    },
  };
}
