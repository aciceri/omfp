/**
 * The TypeScript daemon as the shell sees it (D-25, D-40, DMN-1410): the program that runs it, its default places,
 * the line it prints once it listens, the files of its data directory, and finding or starting the local daemon of a
 * data directory. The daemon listening on the address its command line names (`--listen`, else 127.0.0.1:7420) is
 * reused when it answers there as an omfp daemon; else one is started detached in the background (D-16), under the
 * tray (`omfp daemon --tray`, DMN-128) where the shell has one, and its address and token are read from the line it
 * prints. The smoke test's daemon (TST-033) is a child instead, on a random port, stopped with the window.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** The variable naming the daemon's program (the sources' `main.ts` in development). */
export const PROGRAM_VARIABLE = "OMFP_DAEMON_BIN";
/** The daemon's program beside `omfp`, else on `PATH`. */
export const PROGRAM_NAME = "omfp-daemon";
/** The daemon's default address. */
export const DEFAULT_LISTEN = "127.0.0.1:7420";
/** How long a started daemon gets to print the line saying it listens. */
const START_DEADLINE_MS = 60_000;
/** How long the probe of a running daemon waits. */
const PROBE_TIMEOUT_MS = 2_000;

/** Says something on stderr, as every command of the shell does. */
export function note(line: string): void {
  process.stderr.write(`${line}\n`);
}

/** The daemon's program: `OMFP_DAEMON_BIN`, else `omfp-daemon` beside `exe` when it is there, else on `PATH`. */
export function program(variable: string | undefined, exe: string | undefined): string {
  if (variable !== undefined && variable !== "") return variable;
  if (exe !== undefined) {
    const beside = join(dirname(exe), PROGRAM_NAME);
    if (existsSync(beside)) return beside;
  }
  return PROGRAM_NAME;
}

/** The daemon's program for this process (`OMFP_BIN` is the `omfp` launcher the packages install). */
export function currentProgram(): string {
  return program(process.env[PROGRAM_VARIABLE], process.env.OMFP_BIN);
}

/** `$<variable>` when it is an absolute path (XDG Base Directory), else `<home>/<fallback>`. */
function xdgBase(
  env: Readonly<Record<string, string | undefined>>,
  variable: string,
  home: string,
  fallback: string[],
) {
  const value = env[variable];
  return value !== undefined && isAbsolute(value) ? value : join(home, ...fallback);
}

/** The default data directory (D-40, DMN-1410): `$XDG_DATA_HOME/omfp`, else `~/.local/share/omfp`, as the daemon's. */
export function defaultDataDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home = homedir(),
): string {
  return join(xdgBase(env, "XDG_DATA_HOME", home, [".local", "share"]), "omfp");
}

/** The default config folder (D-40, DMN-1410): `$XDG_CONFIG_HOME/omfp`, else `~/.config/omfp`, as the daemon's. */
export function defaultConfigDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home = homedir(),
): string {
  return join(xdgBase(env, "XDG_CONFIG_HOME", home, [".config"]), "omfp");
}

/** The user theme file the daemon follows in its config folder (DMN-1273). */
export function themeFile(configDir: string): string {
  return join(configDir, "theme.css");
}

export const tokenFile = (dataDir: string): string => join(dataDir, "token");
/** The log of a daemon started in the background (its stderr, appended). */
export const logFile = (dataDir: string): string => join(dataDir, "daemon.log");
/** The stdout of a daemon started in the background: the line it prints once it listens. */
export const readyFile = (dataDir: string): string => join(dataDir, "daemon.out");

/** The owner's token from the data directory's token file; never created here. */
export function readToken(dataDir: string): string {
  const path = tokenFile(dataDir);
  let token: string;
  try {
    token = readFileSync(path, "utf8").trim();
  } catch {
    throw new Error(`cannot read the token file ${path} (pass --token)`);
  }
  if (token === "") throw new Error(`the token file ${path} is empty (pass --token)`);
  return token;
}

/** A `host:port` address. */
export interface Address {
  host: string;
  port: number;
}

/** Parses `host:port` (`[::1]:7420` for IPv6). */
export function parseAddress(text: string): Address {
  const colon = text.lastIndexOf(":");
  const port = Number(text.slice(colon + 1));
  const host = text.slice(0, colon).replace(/^\[(.*)\]$/, "$1");
  if (colon <= 0 || host === "" || !Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`${text}: not host:port`);
  }
  return { host, port };
}

/** `address` as a client reaches it: a daemon listening on every interface is reached on loopback. */
export function reachable(address: Address): Address {
  if (address.host === "0.0.0.0") return { ...address, host: "127.0.0.1" };
  if (address.host === "::") return { ...address, host: "::1" };
  return address;
}

/** `host:port`, brackets around an IPv6 host. */
export function formatAddress({ host, port }: Address): string {
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/** The line the daemon prints once it listens, `ws://<host>:<port>/api/ws <token>`: its address and token. */
export function parseReady(line: string): { address: Address; token: string } | undefined {
  const [url, token, ...rest] = line.trim().split(" ");
  if (url === undefined || token === undefined || token === "" || rest.length > 0) return undefined;
  if (!url.startsWith("ws://") || !url.endsWith("/api/ws")) return undefined;
  try {
    return { address: parseAddress(url.slice("ws://".length, -"/api/ws".length)), token };
  } catch {
    return undefined;
  }
}

/** Whether an omfp daemon answers at `address`: its `/theme.css` (every omfp daemon serves one) answers 200. */
export async function answers(address: Address): Promise<boolean> {
  try {
    const response = await fetch(`http://${formatAddress(address)}/theme.css`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return response.status === 200;
  } catch {
    return false;
  }
}

/** The value of the daemon's option `name` (`--data`, `--listen`) in `args`, `--name value` or `--name=value`. */
export function optionValue(args: readonly string[], name: string): string | undefined {
  let value: string | undefined;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? "";
    if (arg === name) {
      value = args[at + 1];
      at += 1;
    } else if (arg.startsWith(`${name}=`)) {
      value = arg.slice(name.length + 1);
    }
  }
  return value;
}

/** The plan for `omfp desktop --data-dir <dataDir> -- <daemonArgs>`. */
export interface LocalDaemon {
  /** Absolute data directory. */
  dataDir: string;
  /** `--listen` after `--`, else {@link DEFAULT_LISTEN}. */
  listen: Address;
  /** `--listen` was passed: never replaced. */
  explicitListen: boolean;
  daemonArgs: string[];
  program: string;
}

export function plan(dataDir: string | undefined, daemonArgs: string[], prog = currentProgram()): LocalDaemon {
  if (daemonArgs.some((arg) => arg === "--data" || arg.startsWith("--data="))) {
    throw new Error("daemon arguments after `--`: pass the data directory as --data-dir before `--`");
  }
  const listen = optionValue(daemonArgs, "--listen");
  if (daemonArgs.at(-1) === "--listen") throw new Error("daemon arguments after `--`: --listen needs host:port");
  return {
    dataDir: resolve(dataDir ?? defaultDataDir()),
    listen: parseAddress(listen ?? DEFAULT_LISTEN),
    explicitListen: listen !== undefined,
    daemonArgs,
    program: prog,
  };
}

/** The daemon's command line: its data directory, `--listen <listen>` unless one was passed, then the rest. */
export function commandLine(local: LocalDaemon, listen?: Address): string[] {
  const line = ["--data", local.dataDir];
  if (listen !== undefined && !local.explicitListen) line.push("--listen", formatAddress(listen));
  return [...line, ...local.daemonArgs];
}

/** A daemon found or started: its address, and its token when this process started it. */
export interface Found {
  address: Address;
  token: string | undefined;
}

/**
 * The running daemon's address, or the one started in the background when none answers on `listen`, with its token
 * then. `tray` is the command line running the daemon's program under the tray (`omfp daemon --tray`), when there is
 * one.
 */
export async function findOrStart(local: LocalDaemon, tray?: string[]): Promise<Found> {
  const address = reachable(local.listen);
  if (address.port !== 0 && (await answers(address))) {
    note(`omfp desktop: found the daemon on ${formatAddress(address)}`);
    return { address, token: undefined };
  }
  const child = spawnDaemon(local, undefined, true, tray);
  note(`omfp desktop: started the daemon (pid ${child.pid}), log in ${logFile(local.dataDir)}`);
  try {
    return await waitReady(local, child);
  } finally {
    child.unref();
  }
}

/** The smoke test's daemon: a child on a random port of `listen`'s interface unless `--listen` was passed. */
export async function startChild(local: LocalDaemon): Promise<{ child: ChildProcess } & Found> {
  const child = spawnDaemon(local, { ...local.listen, port: 0 }, false, undefined);
  try {
    return { child, ...(await waitReady(local, child)) };
  } catch (error) {
    child.kill();
    throw error;
  }
}

function spawnDaemon(
  local: LocalDaemon,
  listen: Address | undefined,
  detached: boolean,
  tray?: string[],
): ChildProcess {
  mkdirSync(local.dataDir, { recursive: true, mode: 0o700 });
  const out = openSync(readyFile(local.dataDir), "w", 0o600);
  const log = openSync(logFile(local.dataDir), "a", 0o600);
  try {
    const [command, ...prefix] = tray ?? [local.program];
    const child = spawn(command ?? local.program, [...prefix, ...commandLine(local, listen)], {
      stdio: ["ignore", out, log],
      detached,
      env: tray === undefined ? process.env : { ...process.env, [PROGRAM_VARIABLE]: local.program },
    });
    child.on("error", (error) => note(`omfp desktop: cannot start the daemon ${local.program}: ${error.message}`));
    return child;
  } finally {
    closeSync(out);
    closeSync(log);
  }
}

/** Waits until the started daemon prints its line; fails when it exits first or takes too long. */
async function waitReady(local: LocalDaemon, child: ChildProcess): Promise<Found> {
  const deadline = Date.now() + START_DEADLINE_MS;
  const ready = readyFile(local.dataDir);
  const log = logFile(local.dataDir);
  let exited: number | string | null | undefined;
  child.once("exit", (code, signal) => {
    exited = code ?? signal;
  });
  child.once("error", (error) => {
    exited = error.message;
  });
  for (;;) {
    const text = existsSync(ready) ? readFileSync(ready, "utf8") : "";
    const newline = text.indexOf("\n");
    if (newline >= 0) {
      const line = text.slice(0, newline);
      const parsed = parseReady(line);
      if (parsed === undefined) throw new Error(`the daemon printed ${JSON.stringify(line)}, see ${log}`);
      return { address: reachable(parsed.address), token: parsed.token };
    }
    if (exited !== undefined) throw new Error(`the daemon exited (${exited}), see ${log}`);
    if (Date.now() > deadline) throw new Error(`the daemon did not start in ${START_DEADLINE_MS / 1000} s, see ${log}`);
    await sleep(25);
  }
}
