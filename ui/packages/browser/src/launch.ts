/**
 * Where the browser comes from: a Chromium this plugin starts (`launch`), or one already running that it attaches to
 * (`endpointOf` a `connect` URL). Either way the result is a CDP endpoint (`ws://…/devtools/browser/<id>`).
 *
 * A started Chromium runs in its own process group under a small shell watchdog holding a pipe from this process:
 * when the pipe closes — `close()`, the workspace host's worker terminated, the daemon gone — the watchdog sends
 * SIGTERM to the whole group, waits for Chromium and removes its temporary profile. So no Chromium outlives its
 * workspace host, even when the host is killed without disposing its plugins.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The executables looked up on `PATH`, in order, when no `executable` is given. */
export const CHROMIUM_NAMES = ["chromium", "chromium-browser", "google-chrome"] as const;

/** The Chromium to start: `executable` (a path or a name on `PATH`), else the first of {@link CHROMIUM_NAMES}. */
export function findChromium(executable?: string): string | undefined {
  if (executable !== undefined) return Bun.which(executable) ?? undefined;
  for (const name of CHROMIUM_NAMES) {
    const found = Bun.which(name);
    if (found !== null) return found;
  }
  return undefined;
}

/** A started Chromium. */
export interface Launched {
  /** Its CDP endpoint. */
  endpoint: string;
  /** Its process group's id (the watchdog's pid). */
  pid: number;
  /** Ends the whole process group and removes the profile; resolves once the watchdog exited. */
  close(): Promise<void>;
}

/** How long Chromium may take to open its DevTools port. */
const START_MS = 20_000;
/** Leave time for the group to exit and the profile to be removed inside the host's 3 s stop (DMN-1227). */
export const STOP_MS = 2_000;

/** The caller receives the startup failure even if ending the partially started browser also failed. */
export async function failedStart(cause: unknown, close: () => Promise<void>): Promise<never> {
  try {
    await close();
  } catch (cleanup) {
    throw new AggregateError(
      [cause, cleanup],
      "Browser startup and cleanup both failed. Check the workspace for a remaining browser before retrying.",
      { cause },
    );
  }
  throw cause;
}

/**
 * The watchdog (`sh -c`, `$1` the profile, then Chromium's command line): Chromium starts before SIGTERM is ignored
 * (an ignored signal would be inherited), then the shell blocks on its stdin until the pipe closes.
 */
const WATCHDOG = `dir=$1; shift
"$@" &
trap '' TERM
cat >/dev/null
kill -TERM 0
wait
rm -rf "$dir"`;

/** Starts `executable` headless (or not), with `args` after the plugin's own flags. */
export async function launch(
  executable: string,
  { headless, args }: { headless: boolean; args: readonly string[] },
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const profile = mkdtempSync(join(tmpdir(), "omfp-browser-"));
  const flags = [
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--password-store=basic",
    "--use-mock-keychain",
    "--mute-audio",
    "--window-size=1280,800",
    ...(headless ? ["--headless=new"] : []),
    ...args,
    "about:blank",
  ];
  const child = spawn("sh", ["-c", WATCHDOG, "omfp-browser", profile, executable, ...flags], {
    detached: true,
    stdio: ["pipe", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-2_000);
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const close = async () => {
    child.stdin?.end();
    const timer = setTimeout(() => kill(child), STOP_MS);
    await exited;
    clearTimeout(timer);
    rmSync(profile, { recursive: true, force: true });
  };
  try {
    const endpoint = await devToolsEndpoint(profile, exited, () => stderr.trim(), signal);
    return { endpoint, pid: child.pid ?? 0, close } satisfies Launched;
  } catch (error) {
    return failedStart(error, close);
  }
}

function kill(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // The group is gone already.
  }
}

/** The endpoint Chromium writes to `<profile>/DevToolsActivePort` (its port, then the browser's path) once it listens. */
async function devToolsEndpoint(
  profile: string,
  exited: Promise<void>,
  stderr: () => string,
  signal: AbortSignal,
): Promise<string> {
  const file = join(profile, "DevToolsActivePort");
  let gone = false;
  void exited.then(() => {
    gone = true;
  });
  const deadline = Date.now() + START_MS;
  for (;;) {
    signal.throwIfAborted();
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      // Not written yet.
    }
    const [port, path] = text.split("\n");
    if (port && path) return `ws://127.0.0.1:${port.trim()}${path.trim()}`;
    if (gone) throw new Error(`Chromium exited before it opened its DevTools port: ${stderr() || "no output"}`);
    if (Date.now() > deadline) throw new Error(`Chromium did not open its DevTools port within ${START_MS} ms`);
    await Bun.sleep(50);
  }
}

/**
 * The browser endpoint of `connect`: a `ws://` / `wss://` browser endpoint as it is, else an `http(s)://host:port`
 * DevTools address, whose `/json/version` names it.
 */
export async function endpointOf(connect: string, signal: AbortSignal): Promise<string> {
  const url = new URL(connect);
  if (url.protocol === "ws:" || url.protocol === "wss:") return connect;
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`browser: connect must be an http(s):// DevTools address or a ws(s):// endpoint, not ${connect}`);
  }
  const version = new URL("/json/version", url);
  const response = await fetch(version, { signal });
  if (!response.ok) throw new Error(`browser: ${version} answered ${response.status}`);
  const { webSocketDebuggerUrl } = (await response.json()) as { webSocketDebuggerUrl?: string };
  if (typeof webSocketDebuggerUrl !== "string") throw new Error(`browser: ${version} names no webSocketDebuggerUrl`);
  return webSocketDebuggerUrl;
}
