#!/usr/bin/env bun
/**
 * The `omfp` command (D-15, D-25), on Bun:
 *
 * - `omfp daemon <daemon args>` runs the TypeScript daemon (`OMFP_DAEMON_BIN`, else `omfp-daemon` beside the launcher
 *   or on `PATH`) in the foreground, with `--tray` under the tray icon of the desktop shell (DMN-128);
 * - `omfp desktop [options] [-- <daemon args>]` opens a desktop window on the local daemon, or another one with
 *   `--connect` (M7), optionally on a persistent standalone view (UI-1701);
 * - `omfp theme set <file>` sets the UI theme of a running daemon (UI-091);
 * - `omfp call <method> [<params>]` calls one protocol method and prints its result (`call.ts`, DMN-1300).
 * - `omfp evolve [<checkout>]` turns edited sources into the running version, `--undo` goes back (`evolve.ts`, D-41).
 *
 * The desktop shell is an Electron app (`ui/packages/desktop`, `src/shell/main.ts`): `OMFP_ELECTRON`, else
 * `electron` on `PATH`, runs it, given this folder as its app; with `OMFP_ELECTRON_PACKAGED=1` (the release packages,
 * contrib/release) `OMFP_ELECTRON` is a packaged Electron whose own app runs the shell, given no folder.
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CALL_USAGE, call } from "./call.ts";
import { currentProgram, note } from "./daemon.ts";
import { EVOLVE_USAGE, type EvolveCommand, runEvolve } from "./evolve.ts";
import { resolveTarget, setTheme } from "./remote.ts";
import { version } from "./version.ts";

const USAGE = `usage: omfp daemon [--tray] [<daemon args>]
       omfp daemon --help
       omfp desktop [--connect <url>] [--token <token>] [--data-dir <dir>] [--thread <id> | --workspace <ws>
                    [--prompt <text>]] [--view <id>] [--modus <id>] [-- <daemon args>]
       omfp desktop [--connect <url>] [--token <token>] [--data-dir <dir>]
                    --standalone --workspace <ws> --view <id> [-- <daemon args>]
       omfp theme set <file> [--daemon <url>] [--token <token>] [--data-dir <dir>]
       ${CALL_USAGE.replace("usage: ", "")}
       ${EVOLVE_USAGE}
       omfp --version`;

/**
 * Runs `command` with `args`, its output this process's, passing on the stop signals; resolves with its status. The
 * child has a process group of its own, so a terminal's Ctrl+C reaches it once, through this process: a second
 * SIGINT would be a forced stop of the daemon.
 */
async function run(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const child = spawn(command, args, { stdio: "inherit", env, detached: true });
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal === "SIGHUP" ? "SIGTERM" : signal);
  const handlers = (["SIGTERM", "SIGINT", "SIGHUP"] as const).map((signal) => {
    const handler = forward(signal);
    process.on(signal, handler);
    return () => process.off(signal, handler);
  });
  const exited = Promise.withResolvers<number>();
  child.once("error", (error) => {
    note(`omfp: cannot run ${command}: ${error.message}`);
    exited.resolve(127);
  });
  child.once("exit", (code, signal) => exited.resolve(code ?? 128 + (signal === "SIGINT" ? 2 : 15)));
  try {
    return await exited.promise;
  } finally {
    for (const off of handlers) off();
  }
}

/** The Electron command line of the desktop shell in `mode` (`desktop`, `tray`). */
export function shellCommand(
  mode: "desktop" | "tray",
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): [string, string[]] {
  const electron = env.OMFP_ELECTRON || "electron";
  if (env.OMFP_ELECTRON_PACKAGED === "1") return [electron, [mode, ...args]];
  return [electron, [resolve(import.meta.dirname, ".."), mode, ...args]];
}

/** The value of `--name value` / `--name=value` in `args`, and `args` without it. */
function take(args: string[], name: string): [string | undefined, string[]] {
  const rest: string[] = [];
  let value: string | undefined;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? "";
    if (arg === `--${name}`) {
      value = args[at + 1];
      if (value === undefined) throw new Error(`--${name} needs a value`);
      at += 1;
    } else if (arg.startsWith(`--${name}=`)) value = arg.slice(name.length + 3);
    else rest.push(arg);
  }
  return [value, rest];
}

async function themeSet(args: string[]): Promise<number> {
  const [daemon, afterDaemon] = take(args, "daemon");
  const [token, afterToken] = take(afterDaemon, "token");
  const [dataDir, rest] = take(afterToken, "data-dir");
  const [file, ...extra] = rest;
  if (file === undefined || extra.length > 0 || file.startsWith("--")) throw new Error(USAGE);
  const css = readFileSync(file, "utf8");
  const target = await resolveTarget({
    ...(daemon === undefined ? {} : { daemon }),
    ...(token === undefined ? {} : { token }),
    ...(dataDir === undefined ? {} : { dataDir }),
  });
  await setTheme(target, css);
  console.log(`theme set from ${file} on ${target.url}`);
  return 0;
}

async function evolveCommand(args: string[]): Promise<number> {
  const [title, afterTitle] = take(args, "title");
  const [daemon, afterDaemon] = take(afterTitle, "daemon");
  const [token, afterToken] = take(afterDaemon, "token");
  const [dataDir, afterData] = take(afterToken, "data-dir");
  const [configDir, rest] = take(afterData, "config-dir");
  const flags = rest.filter((arg) => arg.startsWith("--"));
  const unlanded = flags.includes("--unlanded");
  const modes = flags.filter((arg) => arg !== "--unlanded");
  const [checkout, ...extra] = rest.filter((arg) => !arg.startsWith("--"));
  const mode = { "--check": "check", "--undo": "undo", "--list": "list", "--base": "base", "": "apply" }[
    modes[0] ?? ""
  ] as EvolveCommand["mode"] | undefined;
  // Only a release that is made can be a trial.
  const made = mode === "apply" || mode === "check";
  if (mode === undefined || modes.length > 1 || extra.length > 0 || (unlanded && !made)) throw new Error(USAGE);
  return runEvolve({ checkout, title, mode, unlanded, daemon, token, dataDir, configDir });
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  switch (command) {
    case "daemon": {
      const tray = args.includes("--tray");
      const daemonArgs = args.filter((arg) => arg !== "--tray");
      if (!tray || daemonArgs.includes("--help") || daemonArgs.includes("-h")) return run(currentProgram(), daemonArgs);
      const [electron, shellArgs] = shellCommand("tray", daemonArgs);
      return run(electron, shellArgs, { ...process.env, OMFP_DAEMON_BIN: currentProgram() });
    }
    case "desktop": {
      const [electron, shellArgs] = shellCommand("desktop", args);
      return run(electron, shellArgs, { ...process.env, OMFP_DAEMON_BIN: currentProgram() });
    }
    case "theme": {
      const [sub, ...rest] = args;
      if (sub !== "set") throw new Error(USAGE);
      return themeSet(rest);
    }
    case "call":
      return call(args);
    case "evolve":
      return evolveCommand(args);
    case "--version":
    case "-V":
      console.log(`omfp ${version()}`);
      return 0;
    case "--help":
    case "-h":
    case "help":
      console.log(USAGE);
      return 0;
    default:
      throw new Error(USAGE);
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      note(
        `omfp${process.argv[2] === undefined ? "" : ` ${process.argv[2]}`}: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exit(error instanceof Error && error.message === USAGE ? 2 : 1);
    },
  );
}
