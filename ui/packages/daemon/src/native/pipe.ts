/**
 * Newline JSON between a native host and one direct child, no shell (DMN-1730). Retain bounded unread
 * bytes across chunks. A framing error ends the channel. Process diagnostics never carry provider output.
 */
import { isObject } from "@omfp/core";
import { OUTPUT_GRACE_MS, retireGroup } from "../process-group.ts";
import { RpcFailure } from "../rpc.ts";
import { readFrames } from "./frames.ts";

export interface Invocation {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** Yield only when enough output has accumulated to need a kernel acknowledgement (DMN-2119). */
  readonly waitForDelivery?: () => Promise<void> | undefined;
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

export function openPipe(
  { command, cwd, env, waitForDelivery }: Invocation,
  receive: (frame: Record<string, unknown>) => void | Promise<void>,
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
  const retire = retireGroup(child, OUTPUT_GRACE_MS);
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
      outputDeadline = setTimeout(() => output.abort(), OUTPUT_GRACE_MS);
      return code;
    });
    const issue = await readFrames(
      child.stdout,
      limit,
      (frame) => {
        if (closing) return false;
        const pause = receive(frame) ?? waitForDelivery?.();
        if (pause) return pause.then(() => !closing);
        return !closing;
      },
      output.signal,
    );
    if (issue) end(issue);
    if (!closing && child.exitCode === null && child.signalCode === null)
      exitDeadline = setTimeout(() => end("io"), OUTPUT_GRACE_MS);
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
