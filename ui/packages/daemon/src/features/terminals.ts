/**
 * Terminals (TRM-100..TRM-103, TRM-106): interactive PTY sessions for widgets and agents, memory-only, on Bun's own PTY
 * (`Bun.spawn({ terminal })`). `terminals.start` runs `sh -c <command>` in the workspace folder (or a relative `cwd`
 * inside it); `terminal/<id>` carries the session's state, its bounded raw output (base64 chunks, at most 1 MiB) and
 * its exit; `terminals.input` / `resize` / `kill` drive it; `terminals.screen` answers the visible text from a small
 * VT emulator (`terminals/screen.ts`), long-polling for a change of revision. Sessions outlive windows and are killed
 * when the daemon stops. Input is never kept. Their `$SHELL` is the user's login shell (`loginShell`), not the
 * daemon's, which may be a dev shell's non-interactive bash.
 */

import { statSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join, normalize, sep } from "node:path";
import type { StartTerminalParams, TerminalEvent, TerminalInfo, TerminalScreen, TerminalState } from "@omfp/protocol";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import type { EventLog } from "../kernel/event-log.ts";
import { ulid } from "../kernel/ids.ts";
import { RpcFailure } from "../rpc.ts";
import { terminalHangUpGraceMs } from "./settings.ts";
import { Screen } from "./terminals/screen.ts";

/**
 * The user's login shell, as the password database has it (`lookup`), else `$SHELL`, else `/bin/sh`. A daemon started
 * from `nix develop` has the dev shell's bash as `$SHELL`, which reads the user's `~/.bashrc` but lacks its features.
 */
export function loginShell(
  lookup: () => string | null | undefined = () => userInfo().shell,
  env: Record<string, string | undefined> = Bun.env,
): string {
  let shell: string | null | undefined;
  try {
    shell = lookup();
  } catch {
    // No password entry (a container's unknown uid): the environment says.
  }
  return (
    [shell, env.SHELL].find((candidate) => candidate !== undefined && candidate !== null && candidate !== "") ??
    "/bin/sh"
  );
}

/** Raw output bytes a session keeps for new subscribers. */
export const SCROLLBACK_BYTES = 1024 * 1024;
/** Chunks it keeps, so a program writing one byte at a time cannot pile up entries. */
export const SCROLLBACK_CHUNKS = 4096;
/** Largest output event, in bytes. */
export const READ_CHUNK = 16 * 1024;
/** Output events kept for replay: never more raw bytes than the scrollback. */
const REPLAY_EVENTS = SCROLLBACK_BYTES / READ_CHUNK;
export const MAX_COLS = 400;
export const MAX_ROWS = 200;
/** Longest wait of one `terminals.screen`. */
export const MAX_SCREEN_WAIT_MS = 30_000;
/** How long an exited program's last output may take to drain from the PTY before the exit is published. */
const DRAIN_MS = 200;
/** Finished sessions kept for late subscribers and `terminals.screen`; older unfollowed ones are forgotten. */
export const FINISHED_KEPT = 16;
/** How long a daemon stop waits for its terminals' programs after SIGTERM before it SIGKILLs them. */
const STOP_GRACE_MS = 2_000;
/** How often a finished session's process group is checked while what its program started still runs. */
const GROUP_CHECK_MS = 2_000;
/**
 * Emulator work done per kernel tick for one session (characters and cells written, `Screen.run`): output that costs
 * more (thousands of full-screen clears in one chunk) is finished over later ticks, so the kernel stays responsive.
 */
export const SCREEN_BUDGET = 65_536;

/** One session. */
interface Session {
  workspaceId: string;
  /** The thread whose agent started it (TRM-200's provenance). */
  startedBy: string | undefined;
  process: Bun.Subprocess;
  terminal: Bun.Terminal;
  log: EventLog<TerminalEvent, TerminalState>;
  screen: Screen;
  revision: number;
  /** Wakes the `terminals.screen` calls waiting for a new revision. */
  waiters: Set<() => void>;
  /** Byte length of each kept scrollback chunk, oldest first. */
  chunkBytes: number[];
  retainedBytes: number;
  /** A later tick will go on with the screen's queued output. */
  advancing: boolean;
  /** Its process group was seen gone: never signalled again (the id may be reused). */
  groupGone: boolean;
  /** It was hung up while running: its group gets SIGKILL once the grace period ends, if still there. */
  hungUp: boolean;
}

export function install(k: KernelContext): void {
  const sessions = new Map<string, Session>();
  const shell = loginShell();
  let closed = false;

  const require = (id: string): Session => {
    const session = sessions.get(id);
    if (session === undefined) throw new RpcFailure("not_found", `terminal ${id} was not found`);
    return session;
  };

  const bump = (session: Session) => {
    session.revision += 1;
    for (const wake of session.waiters) wake();
    session.waiters.clear();
  };

  /** Folds an event into the topic's state; output beyond the bounds drops the oldest chunks (TRM-103). */
  const apply = (session: () => Session) => (state: TerminalState, event: TerminalEvent) => {
    if (event.kind === "exited") {
      state.terminal.status = { state: "exited", code: event.code ?? null, endedAt: event.endedAt };
      return state;
    }
    const kept = session();
    const bytes = base64Length(event.data);
    state.scrollback.push(event.data);
    kept.chunkBytes.push(bytes);
    kept.retainedBytes += bytes;
    let remove = 0;
    while (
      (kept.retainedBytes > SCROLLBACK_BYTES || state.scrollback.length - remove > SCROLLBACK_CHUNKS) &&
      remove + 1 < state.scrollback.length
    ) {
      const old = kept.chunkBytes[remove] ?? 0;
      kept.retainedBytes -= old;
      state.dropped += old;
      remove += 1;
    }
    if (remove > 0) {
      state.scrollback.splice(0, remove);
      kept.chunkBytes.splice(0, remove);
    }
    return state;
  };

  /** Runs the session's emulator for one budget; what is left runs on a later tick. */
  const advance = (session: Session) => {
    const done = session.screen.run(SCREEN_BUDGET);
    bump(session);
    if (done || session.advancing) return;
    session.advancing = true;
    setImmediate(() => {
      session.advancing = false;
      advance(session);
    });
  };

  const output = (session: Session, data: Uint8Array) => {
    session.screen.write(data);
    for (let start = 0; start < data.length; start += READ_CHUNK) {
      const chunk = data.subarray(start, start + READ_CHUNK);
      session.log.push({
        kind: "output",
        data: Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length).toString("base64"),
      });
    }
    advance(session);
  };

  k.methods.define("terminals.start", (raw, call): TerminalInfo => {
    const params = new Params("terminals.start", raw);
    const request: StartTerminalParams = {
      workspaceId: params.string("workspaceId"),
      command: params.string("command"),
      cwd: params.optionalString("cwd") ?? null,
      cols: dimension(params, "cols"),
      rows: dimension(params, "rows"),
    };
    if (request.command.trim() === "") throw new RpcFailure("bad_request", "terminal command is empty");
    checkSize(request.cols, request.rows);
    const workspace = k.workspaces.require(request.workspaceId);
    const cwd = resolveCwd(workspace.path, request.cwd ?? undefined);
    if (closed) throw new RpcFailure("internal", "terminal sessions are shutting down");

    const id = ulid();
    const info: TerminalInfo = {
      id,
      workspaceId: request.workspaceId,
      command: request.command,
      cwd,
      cols: request.cols,
      rows: request.rows,
      startedAt: Date.now(),
      status: { state: "running" },
    };
    let session: Session | undefined;
    const current = () => session as Session;
    const { promise: drained, resolve: drain } = Promise.withResolvers<void>();
    let process: Bun.Subprocess;
    try {
      // Terminal options, not a `Bun.Terminal` object: only then does the program lead a session and process group of
      // its own (with a shared object it stays in the daemon's group), which signals reach whole.
      process = Bun.spawn(["sh", "-c", request.command], {
        cwd,
        // How to reach the daemon (DMN-1411) too.
        env: { ...Bun.env, ...k.scriptEnv(), SHELL: shell, TERM: "xterm-256color", COLORTERM: "truecolor" },
        terminal: {
          cols: request.cols,
          rows: request.rows,
          name: "xterm-256color",
          data: (_terminal, data) => {
            if (session !== undefined) output(session, data);
          },
          exit: () => drain(),
        },
      });
    } catch (error) {
      throw new RpcFailure("internal", `terminal I/O failed: ${error instanceof Error ? error.message : error}`);
    }
    const terminal = process.terminal;
    if (terminal === undefined) throw new RpcFailure("internal", "terminal I/O failed: no PTY");
    session = {
      workspaceId: request.workspaceId,
      startedBy: call.principal.kind === "agent" ? call.principal.threadId : undefined,
      process,
      terminal,
      log: k.topics.log(
        `terminal/${id}`,
        { terminal: info, scrollback: [], dropped: 0 },
        apply(current),
        REPLAY_EVENTS,
      ),
      screen: new Screen(request.cols, request.rows),
      revision: 0,
      waiters: new Set(),
      chunkBytes: [],
      retainedBytes: 0,
      advancing: false,
      groupGone: false,
      hungUp: false,
    };
    sessions.set(id, session);
    const started = session;
    void process.exited.then(async () => {
      // The program's last output may still be in the PTY; a child it left holding the PTY is hung up by closing it.
      const { promise: late, resolve: give } = Promise.withResolvers<void>();
      const timer = setTimeout(give, DRAIN_MS);
      await Promise.race([drained, late]);
      clearTimeout(timer);
      terminal.close();
      started.log.push({ kind: "exited", code: process.exitCode, endedAt: Date.now() });
      bump(started);
      watchGroup(started);
      forgetFinished();
    });
    return { ...info, status: { ...info.status } };
  });

  /** Forgets the oldest finished sessions nobody follows beyond the newest `FINISHED_KEPT` finished ones. */
  const forgetFinished = () => {
    const finished = [...sessions].filter(([, session]) => !isRunning(session));
    let excess = finished.length - FINISHED_KEPT;
    if (excess <= 0) return;
    finished.sort(([, a], [, b]) => endedAt(a) - endedAt(b));
    for (const [id, session] of finished) {
      if (excess === 0) return;
      if (session.log.followers > 0) continue;
      // What the program left running goes with it: nothing could reach it once forgotten.
      if (groupAlive(session)) signal(session, "SIGKILL");
      sessions.delete(id);
      excess -= 1;
    }
  };

  /** Follows a finished session's process group while something its program started still runs in it. */
  const watchGroup = (session: Session) => {
    if (!groupAlive(session)) return;
    const timer = setInterval(() => {
      if (!groupAlive(session)) clearInterval(timer);
    }, GROUP_CHECK_MS);
    timer.unref();
  };

  k.topics.define("terminal", (id) => {
    if (id === undefined) throw new RpcFailure("bad_request", "`terminal` needs a terminal id: `terminal/<id>`");
    return require(id).log;
  });

  k.methods.define("terminals.input", (raw) => {
    const params = new Params("terminals.input", raw);
    const session = require(params.string("terminalId"));
    const data = params.string("data");
    if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
      throw new RpcFailure("bad_request", "terminal data is not valid base64");
    }
    if (isRunning(session)) session.terminal.write(Buffer.from(data, "base64"));
    return {};
  });

  k.methods.define("terminals.resize", (raw) => {
    const params = new Params("terminals.resize", raw);
    const cols = dimension(params, "cols");
    const rows = dimension(params, "rows");
    checkSize(cols, rows);
    const session = require(params.string("terminalId"));
    if (!session.terminal.closed) session.terminal.resize(cols, rows);
    session.screen.resize(cols, rows);
    bump(session);
    return {};
  });

  /**
   * Hangs up a running program, then SIGKILLs its process group if it is still there after
   * `daemon.terminalHangUpGraceMs` (a program ignoring SIGHUP); kills at once what a finished one left running.
   */
  const hangUp = (session: Session) => {
    if (!isRunning(session)) {
      if (groupAlive(session)) signal(session, "SIGKILL");
      return;
    }
    signal(session, "SIGHUP");
    if (session.hungUp) return;
    session.hungUp = true;
    const timer = setTimeout(() => {
      if (groupAlive(session)) signal(session, "SIGKILL");
    }, terminalHangUpGraceMs(k));
    timer.unref();
  };

  k.methods.define("terminals.kill", (raw) => {
    const session = require(new Params("terminals.kill", raw).string("terminalId"));
    // A hang-up, as closing its terminal would; what a finished program left running is killed.
    hangUp(session);
    return {};
  });

  k.methods.define("terminals.screen", async (raw): Promise<TerminalScreen> => {
    const params = new Params("terminals.screen", raw);
    const session = require(params.string("terminalId"));
    const after = optionalInteger(params, "afterRevision");
    const waitMs = optionalInteger(params, "waitMs") ?? 0;
    if (waitMs > MAX_SCREEN_WAIT_MS) {
      throw new RpcFailure("bad_request", `terminal screen wait must not exceed ${MAX_SCREEN_WAIT_MS} ms`);
    }
    if (waitMs > 0 && isRunning(session) && after === session.revision) {
      const { promise, resolve } = Promise.withResolvers<void>();
      session.waiters.add(resolve);
      const timer = setTimeout(resolve, waitMs);
      await promise;
      clearTimeout(timer);
      session.waiters.delete(resolve);
    }
    const { screen } = session;
    return {
      revision: session.revision,
      cols: screen.cols,
      rows: screen.rows,
      contents: screen.contents(),
      cursor: screen.cursor,
      alternateScreen: screen.alternateScreen,
      status: { ...session.log.state.terminal.status },
    };
  });

  // TRM-200: a stopped thread (its spawned tree on a cascade) takes the terminals its agent started; a removed
  // workspace all of its terminals, forgotten as well.
  k.threads.onStopped((thread) => {
    for (const session of sessions.values()) {
      if (session.startedBy === thread.id) hangUp(session);
    }
  });
  // A removed workspace's terminals are forgotten at once, but kept for the stop until the grace period
  // (`daemon.terminalHangUpGraceMs`) ends: SIGHUP to each process group, then SIGKILL, which also ends what ignored the
  // hang-up after the shell itself exited.
  const ending = new Set<Session>();
  k.workspaces.onRemoved((workspace) => {
    for (const [id, session] of sessions) {
      if (session.workspaceId !== workspace.id) continue;
      sessions.delete(id);
      if (!isRunning(session) && !groupAlive(session)) continue;
      ending.add(session);
      signal(session, "SIGHUP");
      const timer = setTimeout(() => {
        signal(session, "SIGKILL");
        session.terminal.close();
        ending.delete(session);
      }, terminalHangUpGraceMs(k));
      timer.unref();
    }
  });

  k.busy.add(() => [...sessions.values()].some(isRunning));

  // Each program and what it started (its process group) gets SIGTERM, then SIGKILL after a grace period; the stop
  // resolves once every program exited and every PTY is closed.
  k.onStop(async () => {
    closed = true;
    const running = [...sessions.values(), ...ending].filter((session) => isRunning(session) || groupAlive(session));
    for (const session of sessions.values()) for (const wake of session.waiters) wake();
    for (const session of running) signal(session, "SIGTERM");
    const { promise: grace, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, STOP_GRACE_MS);
    await Promise.race([Promise.all(running.map((session) => session.process.exited)), grace]);
    clearTimeout(timer);
    for (const session of running) signal(session, "SIGKILL");
    await Promise.all(running.map((session) => session.process.exited));
    // What the shells left behind is reaped by init once killed; wait (briefly) until no group is left.
    const deadline = Date.now() + STOP_GRACE_MS;
    while (running.some(groupAlive) && Date.now() < deadline) await Bun.sleep(10);
    for (const session of [...sessions.values(), ...running]) session.terminal.close();
  });
}

/**
 * Whether a process of the session's group still runs: its program, or what the program started there. Once the group
 * is seen gone it is never signalled again, since its id may then be reused (while it exists, no new process gets it).
 */
function groupAlive(session: Session): boolean {
  if (session.groupGone) return false;
  try {
    process.kill(-session.process.pid, 0);
    return true;
  } catch {
    session.groupGone = true;
    return false;
  }
}

/** Sends `name` to the session's process group: a PTY's program leads its own, with whatever it started. */
function signal(session: Session, name: NodeJS.Signals): void {
  if (session.groupGone) return;
  try {
    process.kill(-session.process.pid, name);
  } catch {
    session.groupGone = true;
  }
}

function endedAt(session: Session): number {
  const { status } = session.log.state.terminal;
  return status.state === "exited" ? status.endedAt : Number.POSITIVE_INFINITY;
}

function isRunning(session: Session): boolean {
  return session.log.state.terminal.status.state === "running";
}

/** Bytes of a padded base64 string. */
function base64Length(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

function dimension(params: Params, key: string): number {
  const value = params.raw(key);
  if (typeof value !== "number" || !Number.isInteger(value)) throw params.invalid(`\`${key}\` must be an integer`);
  return value;
}

function optionalInteger(params: Params, key: string): number | undefined {
  const value = params.raw(key);
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw params.invalid(`\`${key}\` must be a non-negative integer`);
  }
  return value;
}

function checkSize(cols: number, rows: number): void {
  if (cols < 1 || rows < 1 || cols > MAX_COLS || rows > MAX_ROWS) {
    throw new RpcFailure("bad_request", `terminal dimensions must be between 1x1 and ${MAX_COLS}x${MAX_ROWS}`);
  }
}

/** The workspace folder, or `cwd` inside it: relative, no `..`, an existing directory. */
function resolveCwd(workspace: string, cwd: string | undefined): string {
  if (cwd === undefined) return workspace;
  const invalid = () => new RpcFailure("bad_request", `terminal cwd must be a directory inside the workspace: ${cwd}`);
  if (isAbsolute(cwd) || cwd.split(/[\\/]/).includes("..")) throw invalid();
  const folder = normalize(join(workspace, cwd));
  if (folder !== workspace && !folder.startsWith(workspace + sep)) throw invalid();
  try {
    if (!statSync(folder).isDirectory()) throw invalid();
  } catch {
    throw invalid();
  }
  return folder.endsWith(sep) && folder !== sep ? folder.slice(0, -1) : folder;
}
