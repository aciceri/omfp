/** The command line of `omfp desktop` (M7, UI-214), as the shell's main process gets it. */

import type { Launch } from "./policy.ts";

export interface DesktopOptions {
  /** Opens the window on this daemon (`https://host:7414`) instead of the local one. */
  connect?: string;
  /** Access token (DMN-003); default: the one of the daemon started here, else the data directory's token file. */
  token?: string;
  /** Data directory of the local daemon; also holds the window's web storage (`electron/`). */
  dataDir?: string;
  launch: Launch;
  /** Arguments for the daemon when the local daemon has to be started (after `--`). */
  daemonArgs: string[];
}

const VALUES = ["connect", "token", "data-dir", "thread", "workspace", "view", "prompt"] as const;
type Value = (typeof VALUES)[number];

/**
 * Parses `omfp desktop`'s arguments. Other `--switch` and `--switch=value` arguments before `--` are Chromium's
 * (`--ozone-platform=x11`), which Electron's own command line also holds: they are left alone.
 */
export function parseDesktopArgs(args: readonly string[]): DesktopOptions {
  const values: Partial<Record<Value, string>> = {};
  let at = 0;
  for (; at < args.length; at += 1) {
    const arg = args[at] ?? "";
    if (arg === "--") break;
    const equals = arg.indexOf("=");
    const name = (equals < 0 ? arg : arg.slice(0, equals)).replace(/^--/, "") as Value;
    if (!arg.startsWith("--")) throw new Error(`omfp desktop: unexpected argument \`${arg}\``);
    if (!VALUES.includes(name)) continue;
    let value: string | undefined;
    if (equals >= 0) value = arg.slice(equals + 1);
    else {
      value = args[at + 1];
      at += 1;
    }
    if (value === undefined) throw new Error(`omfp desktop: --${name} needs a value`);
    values[name] = value;
  }
  const daemonArgs = args.slice(at + 1);
  if (values.thread !== undefined && values.workspace !== undefined) {
    throw new Error("omfp desktop: --thread and --workspace exclude each other");
  }
  if (values.prompt !== undefined && values.workspace === undefined) {
    throw new Error("omfp desktop: --prompt needs --workspace");
  }
  if (values.connect !== undefined && daemonArgs.length > 0) {
    throw new Error("omfp desktop: daemon arguments after `--` need the local daemon; drop them or --connect");
  }
  return {
    ...(values.connect === undefined ? {} : { connect: values.connect }),
    ...(values.token === undefined ? {} : { token: values.token }),
    ...(values["data-dir"] === undefined ? {} : { dataDir: values["data-dir"] }),
    launch: { thread: values.thread, workspace: values.workspace, view: values.view, prompt: values.prompt },
    daemonArgs,
  };
}
