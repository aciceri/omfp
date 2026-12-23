/**
 * Newline JSON between a native host and one direct child, no shell (DMN-1730). Retain bounded unread
 * bytes across chunks. A framing error ends the channel. Process diagnostics never carry provider output.
 */
import { join } from "node:path";
import { isObject } from "@omfp/core";
import { RpcFailure } from "../rpc.ts";

export interface Invocation {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface NativeOptions extends Invocation {
  readonly access: "supervised" | "full";
  readonly model?: string;
  readonly login?: string;
  readonly authorize?: () => void;
}

/** A local label selects a profile. Only the installed agent can report its active sign-in (DMN-1733). */
export function admission(options: NativeOptions, account: () => Promise<unknown>) {
  return async (signal?: AbortSignal) => {
    if (options.login !== undefined) {
      let active: unknown;
      try {
        active = await account();
      } catch {
        active = undefined;
      }
      if (!isObject(active) || active.email !== options.login)
        throw new RpcFailure(
          "unauthorized",
          "The native agent could not confirm the configured sign-in. No prompt was sent. Sign in with the expected account in this profile.",
        );
    }
    if (signal?.aborted)
      throw new RpcFailure(
        "conflict",
        "The turn stopped before dispatch. Nothing was sent. Send a new message when ready.",
      );
    options.authorize?.();
  };
}

/** Explicitly select a CLI home. Ambient provider keys, tokens and daemon settings never select an account. */
export function profileEnvironment(
  kind: "claude" | "codex",
  home: string,
  source: Readonly<Record<string, string | undefined>> = process.env,
) {
  const env: Record<string, string> = { HOME: home };
  for (const key of [
    "PATH",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TERM",
    "SHELL",
    "USER",
    "LOGNAME",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
  ]) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  if (kind === "claude") env.CLAUDE_CONFIG_DIR = join(home, ".claude");
  else env.CODEX_HOME = join(home, ".codex");
  return Object.freeze(env);
}

export interface Exit {
  readonly reason: "exit" | "closed" | "truncated" | "oversize" | "invalid" | "io" | "backpressure";
  readonly code: number;
  readonly signal: NodeJS.Signals | number | null;
}
export interface Channel {
  send(value: unknown): void;
  close(): Promise<Exit>;
  readonly closed: Promise<Exit>;
}

const MAX_FRAME = 8 * 1024 * 1024;
const GRACE_MS = 750;

export function openPipe(
  { command, cwd, env }: Invocation,
  receive: (frame: Record<string, unknown>) => void,
  limit = MAX_FRAME,
): Channel {
  let child: Bun.Subprocess<"pipe", "pipe", "ignore">;
  try {
    child = Bun.spawn([...command], {
      cwd,
      env: { ...env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      detached: true,
    });
  } catch (error) {
    const code =
      isObject(error) && typeof error.code === "string" && /^E[A-Z]{1,16}$/.test(error.code)
        ? error.code
        : "unavailable";
    throw new RpcFailure(
      "thread_failed",
      "The configured agent could not start. No prompt was sent. Check the executable and working directory.",
      { stage: "spawn", code },
    );
  }
  let closing: Exit["reason"] | undefined;
  let pending = 0;
  let timer: Timer | undefined;
  function signal(value: NodeJS.Signals) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      process.kill(-child.pid, value);
    } catch {
      if (child.exitCode === null && child.signalCode === null) child.kill(value);
    }
  }
  function end(reason: Exit["reason"]) {
    if (closing) return;
    closing = reason;
    signal("SIGTERM");
    timer = setTimeout(() => signal("SIGKILL"), GRACE_MS);
  }

  async function pump(): Promise<Exit> {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      read: for await (const chunk of child.stdout) {
        if (closing) break;
        let start = 0;
        while (start < chunk.byteLength) {
          const nl = chunk.indexOf(10, start);
          const part = chunk.subarray(start, nl < 0 ? chunk.byteLength : nl);
          size += part.byteLength;
          if (size > limit) {
            end("oversize");
            break read;
          }
          chunks.push(Buffer.from(part));
          if (nl < 0) break;
          try {
            const line = decoder.decode(Buffer.concat(chunks, size));
            chunks.length = 0;
            size = 0;
            if (line.trim()) {
              const frame: unknown = JSON.parse(line);
              if (!isObject(frame)) {
                end("invalid");
                break read;
              }
              receive(frame);
              if (closing) break read;
            }
          } catch {
            end("invalid");
            break read;
          }
          start = nl + 1;
        }
      }
      if (size && !closing) end("truncated");
    } catch {
      end("io");
    }
    // A peer can close stdout without exiting. Bound this final wait too.
    if (!closing && child.exitCode === null) {
      timer = setTimeout(() => end("io"), GRACE_MS);
    }
    const code = await child.exited;
    clearTimeout(timer);
    closing ??= "exit";
    return Object.freeze({ reason: closing, code, signal: child.signalCode });
  }
  const closed = pump();
  function send(value: unknown) {
    if (closing)
      throw new RpcFailure("thread_failed", "The harness pipe is closed. Check the session before retrying.");
    const text = JSON.stringify(value);
    const length = Buffer.byteLength(text);
    if (length > limit)
      throw new RpcFailure(
        "limit_reached",
        "This request is too large for the agent. Nothing was sent. Use a smaller input.",
      );
    if (pending + length > 2 * limit) {
      end("backpressure");
      throw new RpcFailure(
        "limit_reached",
        "The agent has stopped reading. This request was not sent. Check the session before restarting.",
      );
    }
    pending += length;
    try {
      child.stdin.write(`${text}\n`);
      const flushed = child.stdin.flush();
      if (typeof flushed === "number") pending -= length;
      else
        void flushed.then(
          () => {
            pending -= length;
          },
          () => end("io"),
        );
    } catch {
      end("io");
    }
  }
  return Object.freeze({
    send,
    closed,
    close() {
      end("closed");
      return closed;
    },
  });
}
