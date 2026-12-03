/**
 * What the desktop shell's window tests share (`just test-desktop`): Electron (`OMFP_ELECTRON`, else `electron`) on
 * a virtual X server of the test file's own (`Xvfb`, {@link onVirtualDisplay}), X11 forced (nixpkgs' wrapper picks Wayland whenever
 * `WAYLAND_DISPLAY` is set), a private runtime directory and home, and never the user's session bus: a bus that does
 * not exist, or a private `dbus-daemon` without service activation. The TypeScript daemon of the sources
 * (`OMFP_DAEMON_BIN`) and the web bundle `OMFP_WEB_BUNDLE` (else `ui/packages/app/dist`).
 */

import { afterAll, beforeAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Subprocess, spawn } from "bun";
import { parseReady } from "../../src/daemon.ts";
import { Bus } from "../../src/dbus.ts";
import { Connection } from "../../src/remote.ts";

export const APP = resolve(import.meta.dir, "../..");
export const DAEMON = resolve(import.meta.dir, "../../../daemon/src/main.ts");
export const CLI = resolve(import.meta.dir, "../../src/cli.ts");
export const WEB = process.env.OMFP_WEB_BUNDLE ?? resolve(import.meta.dir, "../../../app/dist");
export const ELECTRON = process.env.OMFP_ELECTRON || "electron";

/** A temporary directory, removed by `dispose`. */
export function temporary(): { path: string; dispose(): void } {
  const path = mkdtempSync(join(tmpdir(), "omfp-desktop-test-"));
  return { path, dispose: () => rmSync(path, { recursive: true, force: true }) };
}

/**
 * The environment of a shell process in `home`: the file's virtual display, never the user's display, session bus or
 * places.
 */
export function isolated(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const {
    WAYLAND_DISPLAY: _w,
    NIXOS_OZONE_WL: _n,
    DISPLAY: _d,
    XDG_DATA_HOME: _h,
    XDG_CONFIG_HOME: _c,
    ...rest
  } = process.env;
  if (display === undefined) throw new Error("no virtual display: call onVirtualDisplay() in the test file");
  const run = join(home, "run");
  mkdirSync(run, { recursive: true, mode: 0o700 });
  return {
    ...(rest as Record<string, string>),
    DISPLAY: display,
    HOME: home,
    XDG_RUNTIME_DIR: run,
    XDG_SESSION_TYPE: "x11",
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(home, "no-bus")}`,
    OMFP_DAEMON_BIN: process.env.OMFP_DAEMON_BIN ?? DAEMON,
    ...extra,
  };
}

/**
 * `electron <shell switches> <app> <args>` on the display of its environment, killed after `limit` (90 s; a shell
 * that serves a whole file's tests needs more).
 */
export function shellCommand(args: string[], switches: string[] = [], limit = "90s"): string[] {
  return ["timeout", "--kill-after=5s", limit, ELECTRON, "--ozone-platform=x11", ...switches, APP, ...args];
}

/** The display of the file's tests ({@link onVirtualDisplay}). */
let display: string | undefined;

/** Runs the file's tests on a virtual X server of its own, which every shell process of `isolated` uses. */
export function onVirtualDisplay(): void {
  let started: { display: string; stop(): Promise<void> } | undefined;
  beforeAll(async () => {
    started = await startDisplay();
    display = started.display;
  });
  afterAll(async () => {
    await started?.stop();
    display = undefined;
  });
}

/** A virtual X server of its own (`Xvfb`, never the user's display), stopped by `stop`. */
export async function startDisplay(): Promise<{ display: string; stop(): Promise<void> }> {
  for (let number = 90 + Math.floor(Math.random() * 100); number < 400; number += 1) {
    if (existsSync(`/tmp/.X11-unix/X${number}`) || existsSync(`/tmp/.X${number}-lock`)) continue;
    const child = spawn(["Xvfb", `:${number}`, "-screen", "0", "1280x800x24", "-nolisten", "tcp"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    const up = await until(
      `Xvfb :${number}`,
      () => existsSync(`/tmp/.X11-unix/X${number}`) || child.exitCode !== null,
      10_000,
    );
    if (!up || child.exitCode !== null) continue;
    return {
      display: `:${number}`,
      async stop() {
        child.kill();
        await child.exited;
      },
    };
  }
  throw new Error("no free X display");
}

export interface Output {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `command` to its end. */
export async function run(command: string[], env: Record<string, string>): Promise<Output> {
  const child = spawn(command, { env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

/** The `OMFP_SMOKE_READY` state of `output`. */
export function readyState(output: Output): Record<string, unknown> {
  const line = output.stdout.split("\n").find((text) => text.startsWith("OMFP_SMOKE_READY "));
  if (line === undefined) throw new Error(`no ready line:\n${output.stdout}\n${output.stderr}`);
  return JSON.parse(line.slice("OMFP_SMOKE_READY ".length)) as Record<string, unknown>;
}

/** Waits until `attempt` answers something but `undefined`/`false`. */
export async function until<T>(
  what: string,
  attempt: () => T | undefined | false | Promise<T | undefined | false>,
  ms = 30_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await Promise.resolve()
      .then(attempt)
      .catch(() => undefined);
    if (value !== undefined && value !== false) return value as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(100);
  }
}

/** A private session bus (`dbus-daemon`, no service activation), stopped by `stop`. */
export class PrivateBus {
  readonly address: string;
  readonly #process: Subprocess;

  private constructor(address: string, child: Subprocess) {
    this.address = address;
    this.#process = child;
  }

  static async start(dir: string): Promise<PrivateBus> {
    const socket = join(dir, `bus-${Math.random().toString(36).slice(2, 8)}`);
    const config = join(dir, "bus.conf");
    writeFileSync(
      config,
      `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:path=${socket}</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
`,
    );
    const child = spawn(["dbus-daemon", `--config-file=${config}`, "--nofork", "--print-address=1"], {
      stdout: "pipe",
      stderr: "inherit",
    });
    const reader = child.stdout.getReader();
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("dbus-daemon printed no address");
      text += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    return new PrivateBus(text.trim(), child);
  }

  connect(): Promise<Bus> {
    return Bus.connect(this.address);
  }

  async stop(): Promise<void> {
    this.#process.kill();
    await this.#process.exited;
  }
}

/** A daemon of the sources on a random port with temporary places, stopped by `stop`. */
export class TestDaemon {
  readonly url: string;
  readonly token: string;
  readonly dir: string;
  readonly #process: Subprocess;

  private constructor(url: string, token: string, dir: string, child: Subprocess) {
    this.url = url;
    this.token = token;
    this.dir = dir;
    this.#process = child;
  }

  /** `http://host:port/`. */
  get base(): string {
    return this.url.replace(/^ws:/, "http:").replace(/api\/ws$/, "");
  }

  static async start(dir: string): Promise<TestDaemon> {
    const child = spawn(
      [
        "bun",
        DAEMON,
        "--data",
        join(dir, "data"),
        "--home",
        join(dir, "workspaces"),
        "--config",
        join(dir, "config"),
        "--listen",
        "127.0.0.1:0",
        "--web",
        WEB,
      ],
      { env: { ...process.env, HOME: dir }, stdout: "pipe", stderr: "pipe", stdin: "ignore" },
    );
    const reader = child.stdout.getReader();
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`the daemon printed no line: ${await new Response(child.stderr).text()}`);
      text += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    const ready = parseReady(text.split("\n")[0] ?? "");
    if (ready === undefined) throw new Error(`the daemon printed ${text}`);
    return new TestDaemon(`ws://127.0.0.1:${ready.address.port}/api/ws`, ready.token, dir, child);
  }

  /** A connection on the protocol. */
  connect(): Promise<Connection> {
    return Connection.open({ url: this.url, token: this.token }, "omfp/desktop-test");
  }

  async stop(): Promise<void> {
    this.#process.kill("SIGTERM");
    await this.#process.exited;
  }
}

/** Whether something answers HTTP at `address` (`host:port`). */
export async function listening(address: string): Promise<boolean> {
  try {
    await fetch(`http://${address}/theme.css`, { signal: AbortSignal.timeout(1_000) });
    return true;
  } catch {
    return false;
  }
}

/** The address the daemon of `data` printed into its `daemon.out`. */
export function readyAddress(data: string): string {
  const ready = parseReady(readFileSync(join(data, "daemon.out"), "utf8").split("\n")[0] ?? "");
  if (ready === undefined) throw new Error("no ready line in daemon.out");
  return `${ready.address.host}:${ready.address.port}`;
}

/** Every process whose parent chain reaches `pid`, from /proc. */
export function tree(pid: number): number[] {
  const children = new Map<number, number[]>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      children.set(parent, [...(children.get(parent) ?? []), Number(entry)]);
    } catch {}
  }
  const all = [pid];
  for (let at = 0; at < all.length; at += 1) all.push(...(children.get(all[at] ?? 0) ?? []));
  return all;
}

/** A CDP session on one target (the tests drive the window's page and its widget pages through it). */
export interface Cdp {
  send<T = Record<string, unknown>>(method: string, params?: unknown): Promise<T>;
  evaluate<T = unknown>(expression: string, userGesture?: boolean): Promise<T>;
  /** The params of the next event `method` from now on (its domain enabled) that `match` accepts. */
  next<T = Record<string, unknown>>(method: string, match?: (params: T) => boolean): Promise<T>;
  close(): void;
}

/** The shell's main process under `root` (`timeout` → `xvfb-run` → Electron), to signal it directly. */
export function shellPid(root: number): number | undefined {
  return tree(root).find((pid) => {
    try {
      // Chromium rewrites its processes' titles: one line, the arguments separated by spaces.
      const line = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
      return /^\S*\/electron /.test(line) && line.includes(` ${APP} `) && !line.includes("--type=");
    } catch {
      return false;
    }
  });
}

export async function cdp(url: string): Promise<Cdp> {
  const socket = new WebSocket(url);
  const opened = Promise.withResolvers<void>();
  socket.onopen = () => opened.resolve();
  socket.onerror = () => opened.reject(new Error(`CDP ${url}`));
  await opened.promise;
  let next = 0;
  const waiting = new Map<number, (frame: { result?: unknown; error?: { message: string } }) => void>();
  const listeners = new Set<(method: string, params: unknown) => boolean>();
  socket.onmessage = (event) => {
    const frame = JSON.parse(String(event.data)) as {
      id?: number;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { message: string };
    };
    if (frame.id !== undefined) waiting.get(frame.id)?.(frame);
    else if (frame.method !== undefined) {
      for (const listener of listeners) if (listener(frame.method, frame.params)) listeners.delete(listener);
    }
  };
  const send = async <T = Record<string, unknown>>(method: string, params: unknown = {}): Promise<T> => {
    const id = ++next;
    const answer = Promise.withResolvers<{ result?: unknown; error?: { message: string } }>();
    waiting.set(id, answer.resolve);
    socket.send(JSON.stringify({ id, method, params }));
    const frame = await answer.promise;
    if (frame.error) throw new Error(`${method}: ${frame.error.message}`);
    return frame.result as T;
  };
  return {
    send,
    async evaluate<T = unknown>(expression: string, userGesture = false): Promise<T> {
      const result = await send<{ result: { value: T }; exceptionDetails?: unknown }>("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture,
      });
      if (result.exceptionDetails) throw new Error(`evaluate: ${JSON.stringify(result.exceptionDetails)}`);
      return result.result.value;
    },
    next<T = Record<string, unknown>>(method: string, match: (params: T) => boolean = () => true): Promise<T> {
      const heard = Promise.withResolvers<T>();
      listeners.add((name, params) => {
        if (name !== method || !match(params as T)) return false;
        heard.resolve(params as T);
        return true;
      });
      return heard.promise;
    },
    close: () => socket.close(),
  };
}
