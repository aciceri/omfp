/**
 * What the desktop shell's window tests share (`just test-desktop`): Electron (`OMFP_ELECTRON`, else `electron`).
 * On Linux on a virtual X server of the test file's own (`Xvfb`, {@link onVirtualDisplay}), X11 forced (nixpkgs'
 * wrapper picks Wayland whenever `WAYLAND_DISPLAY` is set), a private runtime directory and home, and never the user's
 * session bus: a bus that does not exist, or a private `dbus-daemon` without service activation ({@link LINUX} gates
 * the tests that need one). On macOS on the logged-in user's GUI session (TST-090), with a home of its own. The
 * TypeScript daemon of the sources (`OMFP_DAEMON_BIN`) and the web bundle `OMFP_WEB_BUNDLE` (else
 * `ui/packages/app/dist`).
 */

import { afterAll, beforeAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Subprocess, spawn } from "bun";
import { withBrowserFonts } from "../../../../test/browser-fonts.ts";
import { parseReady } from "../../src/daemon.ts";
import { Bus } from "../../src/dbus.ts";
import { Connection } from "../../src/remote.ts";

export const APP = resolve(import.meta.dir, "../..");
export const DAEMON = resolve(import.meta.dir, "../../../daemon/src/main.ts");
export const CLI = resolve(import.meta.dir, "../../src/cli.ts");
export const WEB = process.env.OMFP_WEB_BUNDLE ?? resolve(import.meta.dir, "../../../app/dist");
export const ELECTRON = process.env.OMFP_ELECTRON || "electron";
/** Whether the tests run on Linux: an X server and session buses of their own; macOS has neither (TST-090). */
export const LINUX = process.platform === "linux";

/** A temporary directory, removed by `dispose`. */
export function temporary(): { path: string; dispose(): void } {
  const path = mkdtempSync(join(tmpdir(), "omfp-desktop-test-"));
  return { path, dispose: () => rmSync(path, { recursive: true, force: true }) };
}

/**
 * The environment of a shell process in `home`: on Linux the file's virtual display, never the user's display,
 * session bus or places; on macOS the user's session, a home of its own (`CFFIXED_USER_HOME` too: Cocoa, so Chromium's
 * home and Downloads folder, reads the user database rather than `HOME`).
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
  const common = { HOME: home, OMFP_DAEMON_BIN: process.env.OMFP_DAEMON_BIN ?? DAEMON };
  if (!LINUX) return { ...(rest as Record<string, string>), ...common, CFFIXED_USER_HOME: home, ...extra };
  if (display === undefined) throw new Error("no virtual display: call onVirtualDisplay() in the test file");
  const run = join(home, "run");
  mkdirSync(run, { recursive: true, mode: 0o700 });
  return {
    ...(rest as Record<string, string>),
    ...common,
    DISPLAY: display,
    XDG_RUNTIME_DIR: run,
    XDG_SESSION_TYPE: "x11",
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(home, "no-bus")}`,
    ...extra,
  };
}

/**
 * `electron <shell switches> <app> <args>` on the display of its environment, killed after `limit` (90 s; a shell
 * that serves a whole file's tests needs more).
 */
export function shellCommand(args: string[], switches: string[] = [], limit = "90s"): string[] {
  const platform = LINUX ? ["--ozone-platform=x11"] : [];
  return ["timeout", "--kill-after=5s", limit, ELECTRON, ...platform, ...switches, APP, ...args];
}

/** The display of the file's tests ({@link onVirtualDisplay}). */
let display: string | undefined;

/**
 * Runs the file's tests on a virtual X server of its own on Linux, which every shell process of `isolated` uses; on
 * macOS they open their windows on the user's session.
 */
export function onVirtualDisplay(): void {
  if (!LINUX) return;
  withBrowserFonts();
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
      .catch((error: unknown) => {
        if (error instanceof CdpClosed) throw error;
        return undefined;
      });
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

/** The processes: id, parent, command line (`ps`, on Linux and macOS alike). */
function processes(): { pid: number; parent: number; command: string }[] {
  const listed = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,args="]).stdout.toString();
  return listed.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line);
    return match === null ? [] : [{ pid: Number(match[1]), parent: Number(match[2]), command: match[3] ?? "" }];
  });
}

/** Every process whose parent chain reaches `pid`, with its command line. */
export function tree(pid: number): { pid: number; command: string }[] {
  const all = processes();
  const found = all.filter((entry) => entry.pid === pid);
  for (let at = 0; at < found.length; at += 1) found.push(...all.filter((entry) => entry.parent === found[at]?.pid));
  return found;
}

/** A CDP session on one target (the tests drive the window's page and its widget pages through it). */
export interface Cdp {
  send<T = Record<string, unknown>>(method: string, params?: unknown): Promise<T>;
  evaluate<T = unknown>(expression: string, userGesture?: boolean): Promise<T>;
  /** The params of the next event `method` from now on (its domain enabled) that `match` accepts. */
  next<T = Record<string, unknown>>(method: string, match?: (params: T) => boolean): Promise<T>;
  close(): void;
}

/** The shell's main process under `root` (`timeout` → nixpkgs' wrapper → Electron), to signal it directly. */
export function shellPid(root: number): number | undefined {
  // Chromium rewrites its processes' titles: one line, the arguments separated by spaces; macOS's binary is `Electron`.
  return tree(root).find(
    ({ command }) => /^\S*\/electron /i.test(command) && command.includes(` ${APP} `) && !command.includes("--type="),
  )?.pid;
}

/** A page can close itself before the debugger answers the command that closed it. */
export class CdpClosed extends Error {
  override name = "CdpClosed";
  constructor(
    readonly operation: string,
    readonly code: number,
  ) {
    super(`DevTools closed during ${operation} (WebSocket code ${code}). Check the target before trying again.`);
  }
}

export async function cdp(url: string): Promise<Cdp> {
  const socket = new WebSocket(url);
  let closed: number | undefined;
  const pending = new Set<(code: number) => void>();
  const end = (code: number) => {
    if (closed !== undefined) return;
    closed = code;
    for (const fail of pending) fail(code);
    pending.clear();
  };
  socket.onclose = (event) => end(event.code);
  const wait = async <T>(operation: string, reply: ReturnType<typeof Promise.withResolvers<T>>): Promise<T> => {
    if (closed !== undefined) throw new CdpClosed(operation, closed);
    const fail = (code: number) => reply.reject(new CdpClosed(operation, code));
    pending.add(fail);
    const timer = setTimeout(
      () => reply.reject(new Error(`DevTools did not answer ${operation} within 30 seconds`)),
      30_000,
    );
    try {
      return await reply.promise;
    } finally {
      clearTimeout(timer);
      pending.delete(fail);
    }
  };
  const opened = Promise.withResolvers<void>();
  socket.onopen = () => opened.resolve();
  socket.onerror = () => opened.reject(new Error("Could not open the target's DevTools connection"));
  try {
    await wait("connection", opened);
  } catch (error) {
    socket.close();
    throw error;
  }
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
    if (closed !== undefined) throw new CdpClosed(method, closed);
    const id = ++next;
    const answer = Promise.withResolvers<{ result?: unknown; error?: { message: string } }>();
    waiting.set(id, answer.resolve);
    try {
      socket.send(JSON.stringify({ id, method, params }));
      const frame = await wait(method, answer);
      if (frame.error) throw new Error(`${method}: ${frame.error.message}`);
      return frame.result as T;
    } finally {
      waiting.delete(id);
    }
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
    async next<T = Record<string, unknown>>(method: string, match: (params: T) => boolean = () => true): Promise<T> {
      const heard = Promise.withResolvers<T>();
      const listener = (name: string, params: unknown) => {
        if (name !== method || !match(params as T)) return false;
        heard.resolve(params as T);
        return true;
      };
      listeners.add(listener);
      try {
        return await wait(method, heard);
      } finally {
        listeners.delete(listener);
      }
    },
    close: () => {
      end(1000);
      socket.close();
    },
  };
}

/**
 * Clicks `selector` in `page` as the user would (the browser's own mouse input, at its center): unlike a script's
 * `click()`, it gives the page a user's gesture the shell sees (UI-696).
 */
export async function userClick(page: Cdp, selector: string): Promise<void> {
  const [x, y] = await page.evaluate<[number, number]>(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    element.scrollIntoView({ block: "center", inline: "center" });
    const box = element.getBoundingClientRect();
    return [box.left + box.width / 2, box.top + box.height / 2];
  })()`);
  for (const type of ["mousePressed", "mouseReleased"])
    await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
}
