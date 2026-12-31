/** The command line of `omfp desktop` (M7, UI-214, UI-1701), as the shell's main process gets it. */

import type { Launch } from "./policy.ts";

export interface DesktopOptions {
  /** Opens the window on this daemon (`https://host:7420`) instead of the local one. */
  connect?: string;
  /** Access token; default: the one of the daemon started here, else the data directory's token file. */
  token?: string;
  /** Data directory of the local daemon; also holds the window's web storage (`electron/`). */
  dataDir?: string;
  launch: Launch;
  /** Arguments for the daemon when the local daemon has to be started (after `--`). */
  daemonArgs: string[];
}

const VALUES = ["connect", "token", "data-dir", "thread", "workspace", "view", "prompt", "modus"] as const;
type Value = (typeof VALUES)[number];

/**
 * Parses `omfp desktop`'s arguments. Other `--switch` and `--switch=value` arguments before `--` are Chromium's
 * (`--ozone-platform=x11`), which Electron's own command line also holds: they are left alone.
 */
export function parseDesktopArgs(args: readonly string[]): DesktopOptions {
  const values: Partial<Record<Value, string>> = {};
  let standalone = false;
  let at = 0;
  for (; at < args.length; at += 1) {
    const arg = args[at] ?? "";
    if (arg === "--") break;
    if (arg === "--standalone") {
      standalone = true;
      continue;
    }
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
  const { thread, workspace, view, prompt, modus } = values;
  let launch: Launch;
  if (standalone) {
    if (thread !== undefined || prompt !== undefined) {
      throw new Error("omfp desktop: --standalone cannot be used with --thread or --prompt");
    }
    if (modus !== undefined) {
      throw new Error(
        "omfp desktop: --standalone cannot be used with --modus, name its view instead: --view <modus>:<view>",
      );
    }
    if (!workspace?.trim() || !view?.trim()) {
      throw new Error("omfp desktop: --standalone needs --workspace and --view");
    }
    if (workspace === "." || workspace === ".." || view === "." || view === "..") {
      throw new Error("omfp desktop: standalone workspace and view cannot be dot segments");
    }
    launch = { standalone: true, workspace, view };
  } else {
    if (thread !== undefined && workspace !== undefined) {
      throw new Error("omfp desktop: --thread and --workspace exclude each other");
    }
    if (prompt !== undefined && workspace === undefined) {
      throw new Error("omfp desktop: --prompt needs --workspace");
    }
    launch = { thread, workspace, view, prompt, ...(modus === undefined ? {} : { modus }) };
  }
  if (values.connect !== undefined && daemonArgs.length > 0) {
    throw new Error("omfp desktop: daemon arguments after `--` need the local daemon; drop them or --connect");
  }
  return {
    ...(values.connect === undefined ? {} : { connect: values.connect }),
    ...(values.token === undefined ? {} : { token: values.token }),
    ...(values["data-dir"] === undefined ? {} : { dataDir: values["data-dir"] }),
    launch,
    daemonArgs,
  };
}
