/**
 * Newline JSON between a native host and one direct child, no shell (DMN-1730). Retain bounded unread
 * bytes across chunks. A framing error ends the channel. Process diagnostics never carry provider output.
 */
import { isObject } from "@omfp/core";
import { RpcFailure } from "../rpc.ts";
import { readFrames } from "./frames.ts";

export interface Invocation {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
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
  const output = new AbortController();
  // A helper can still hold stdout after the leader exits. Retire this group once, regardless of which ends first.
  let retirement: Promise<void> | undefined;
  function retire() {
    retirement ??= stopGroup();
    return retirement;
  }
  let group = true;
  function signal(value: NodeJS.Signals | 0) {
    // Once the group has disappeared its number can be reused. Do not send it another signal.
    if (group) {
      try {
        process.kill(-child.pid, value);
        return true;
      } catch {
        group = false;
      }
    }
    if (child.exitCode !== null || child.signalCode !== null) return false;
    if (value) child.kill(value);
    return true;
  }
  async function stopGroup() {
    if (!signal("SIGTERM")) return;
    const until = performance.now() + GRACE_MS;
    while (performance.now() < until) {
      await Bun.sleep(20);
      if (!signal(0)) return;
    }
    signal("SIGKILL");
  }
  function end(reason: Exit["reason"]) {
    if (closing) return;
    closing = reason;
    void retire();
  }

  async function pump(): Promise<Exit> {
    let outputDeadline: Timer | undefined;
    let exitDeadline: Timer | undefined;
    const exited = child.exited.then(async (code) => {
      clearTimeout(exitDeadline);
      await retire();
      // A detached process outside the group can inherit the pipe. Give final frames a bounded drain.
      outputDeadline = setTimeout(() => output.abort(), GRACE_MS);
      return code;
    });
    const issue = await readFrames(
      child.stdout,
      limit,
      (frame) => {
        if (closing) return false;
        receive(frame);
        return !closing;
      },
      output.signal,
    );
    if (issue) end(issue);
    if (!closing && child.exitCode === null && child.signalCode === null)
      exitDeadline = setTimeout(() => end("io"), GRACE_MS);
    const code = await exited;
    clearTimeout(outputDeadline);
    closing ??= "exit";
    return Object.freeze({ reason: closing, code, signal: child.signalCode });
  }
  const closed = pump();
  function send(value: unknown) {
    if (closing || child.exitCode !== null || child.signalCode !== null)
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
