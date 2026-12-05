/**
 * The desktop and tray daemon's transient systemd user scope (DMN-1450). systemd-run --scope execs in place,
 * so the tray still has the daemon as a direct, detached child and can forward signals to the same PID.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { note } from "./daemon.ts";

/** Try an actual scope, rather than probing separately: the user manager may be unreachable or reject it. */
export function scopeCommand(
  program: string,
  args: string[],
  platform = process.platform,
  env = process.env,
  flatpak = platform === "linux" && existsSync("/.flatpak-info"),
): [string, ...string[]] | undefined {
  if (
    platform !== "linux" ||
    flatpak ||
    env.APPIMAGE ||
    env.APPDIR ||
    env.OMFP_SYSTEMD_SERVICE === "1" ||
    !(env.XDG_RUNTIME_DIR || env.DBUS_SESSION_BUS_ADDRESS)
  ) {
    return undefined;
  }
  return [
    "systemd-run",
    "--user",
    "--scope",
    "--collect",
    "--quiet",
    "--property=OOMPolicy=continue",
    "--expand-environment=no",
    "--",
    "/bin/sh",
    "-c",
    // The marker is on a separate pipe, not in the daemon's ready line or log. Close it before exec.
    'printf x >&3; exec 3>&-; exec "$@"',
    "omfp-scope",
    program,
    ...args,
  ];
}

interface TrayDaemon {
  child: ChildProcess;
  exited: Promise<number>;
}

export async function startTrayDaemon(
  program: string,
  args: string[],
  onChild: (child: ChildProcess) => void,
  canRetry: () => boolean,
  env = process.env,
): Promise<TrayDaemon> {
  const scope = scopeCommand(program, args, process.platform, env);
  if (scope !== undefined) {
    const [runner, ...runnerArgs] = scope;
    const child = spawn(runner, runnerArgs, { stdio: ["ignore", "pipe", "inherit", "pipe"], detached: true, env });
    const exited = watchExit(child);
    onChild(child);
    const admitted = await new Promise<boolean>((resolve) => {
      const pipe = child.stdio[3];
      if (pipe == null) {
        resolve(false);
        return;
      }
      pipe.once("data", () => resolve(true));
      pipe.once("close", () => resolve(false));
      pipe.once("error", () => resolve(false));
    });
    if (admitted) return { child, exited };
    // A daemon that already entered its scope must not be started again, even if it immediately fails.
    // Wait for the failed runner to exit before replacing it, and never retry during a stop.
    await exited;
    if (!canRetry() || child.signalCode !== null) return { child, exited };
  }

  const child = spawn(program, args, { stdio: ["ignore", "pipe", "inherit"], detached: true, env });
  const exited = watchExit(child, program);
  onChild(child);
  return { child, exited };
}

function watchExit(child: ChildProcess, program?: string): Promise<number> {
  return new Promise((resolve) => {
    child.once("error", (error) => {
      if (program !== undefined) note(`omfp daemon: cannot run ${program}: ${error.message}`);
      resolve(127);
    });
    child.once("exit", (code, signal) => resolve(code ?? 128 + (signal === "SIGINT" ? 2 : 15)));
  });
}
