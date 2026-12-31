#!/usr/bin/env bun
/**
 * Command line of the omfp daemon (#396):
 *
 * Run `omfp daemon --help` for the supported options (DMN-1793).
 *
 * Its default places (`places.ts`, DMN-1410): data `$XDG_DATA_HOME/omfp` (else `~/.local/share/omfp`), workspaces
 * root `~/.omfp` (every visible directory in it is a workspace, plus each `--workspace`; created if missing), config
 * folder `$XDG_CONFIG_HOME/omfp` (else `~/.config/omfp`: `theme.css`, and the user init file `init.ts` unless
 * `--user-init` names another: the settings are declared there with `ctx.settings`, native profiles are read separately from `harnesses.json`; on
 * the first run, when it is missing and `--user-init` names none, the starter `init.ts` loading the default flavor and
 * the browser plugin is written there, `kernel/starter.ts`), listening on `127.0.0.1:7420`. The token is `--token`, else the one kept in
 * `<data>/token` (made on the first start), so the UI's URL stays the same across restarts.
 *
 * It sets `PI_OFFLINE=1` and `PI_CODING_AGENT_DIR=<data>/pi-agent` before any host starts (pi reads them where no
 * `agentDir` is passed; every host gets them, DMN-1274), starts the daemon, prints `ws://<host>:<port>/api/ws <token>`
 * on one line of stdout and the UI's URL with `#token=` on stderr, and
 * serves until SIGINT or SIGTERM. `--no-pi` runs native profiles alone (DMN-1764). Without `--model` or `--faux`,
 * new Pi threads use the default model configured in pi, else `anthropic/claude-opus-5-6` (DMN-2040).
 * `--allowed-origin` lets pages of that exact origin open a WebSocket besides the daemon's own; `--thread-host` and
 * `--workspace-host` replace the hosts' modules (tests run fakes); `--idle-timeout` is how long a thread's host that
 * nobody watches and has nothing to do keeps running (DMN-034; default 15, `0` never stops one).
 *
 * The first SIGINT or SIGTERM stops the daemon gracefully (DMN-1120, DMN-1071: no new connections, interrupted turns
 * marked, hosts stopped, store closed) and exits 0; a second signal, or a stop still running after 25 s, exits at once.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname as machine } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { ModelChoice } from "./contracts.ts";
import { STOP_GRACE_MS, startDaemon } from "./kernel/daemon.ts";
import { secret } from "./kernel/ids.ts";
import { writeStarterInit } from "./kernel/starter.ts";
import { DEFAULT_MODEL } from "./pi/models.ts";
import { defaultConfigDir, defaultDataDir, defaultHome } from "./places.ts";
import { READY, RELAUNCH, RESTART, takeInstalled, takeLaunched } from "./releases/child.ts";

const USAGE = `usage: omfp daemon [options]

  --config <dir>          Read init.ts and harnesses.json here (default $XDG_CONFIG_HOME/omfp
                          or ~/.config/omfp). Use peers.json for enrolled machines.
  --no-pi                 Use only Codex, Claude Code and Antigravity profiles from harnesses.json.
                          Omit --model, --faux and --thread-host in this mode.
  --data <dir>            Keep the daemon store here. Try a new directory first.
                          Opening an old store can migrate it. Stop the old daemon
                          and back up the entire directory before upgrading.
  --workspace <dir>       Add a project. Repeat for more projects.
  --home <dir>            Discover projects here (default ~/.omfp).
  --listen <host:port>    Listen on this address (default 127.0.0.1:7420).
  --idle-timeout <min>    Stop idle thread hosts after this many minutes (default 15, 0 disables).
  --help, -h              Show this help and exit before opening the store.

Other options
  [--web <dir>] [--allowed-origin <origin>]… [--user-init <file>] [--token <token>]
  [--model <provider/id> | --faux <module>] [--thread-host <module>] [--workspace-host <module>]`;

function fail(message: string): never {
  process.stderr.write(`omfp daemon: ${message}. No daemon started. Run omfp daemon --help to check the options.\n`);
  process.exit(2);
}

function daemonOptions() {
  try {
    // `just serve -- --data …` hands the daemon a `--` separator before the user's arguments: there are no
    // positional arguments, so a lone `--` is dropped rather than turning every option after it into one.
    return parseArgs({
      args: process.argv.slice(2).filter((arg) => arg !== "--"),
      options: {
        data: { type: "string", default: defaultDataDir() },
        home: { type: "string", default: defaultHome() },
        config: { type: "string", default: defaultConfigDir() },
        listen: { type: "string", default: "127.0.0.1:7420" },
        web: { type: "string" },
        workspace: { type: "string", multiple: true, default: [] },
        "allowed-origin": { type: "string", multiple: true, default: [] },
        "user-init": { type: "string" },
        token: { type: "string" },
        "no-pi": { type: "boolean" },
        help: { type: "boolean", short: "h" },
        model: { type: "string" },
        faux: { type: "string" },
        "thread-host": { type: "string" },
        "workspace-host": { type: "string" },
        "idle-timeout": { type: "string" },
      },
      strict: true,
    }).values;
  } catch (error) {
    // The parser quotes raw arguments. They can contain a token even when the flag itself is wrong.
    if (!(error instanceof Error && "code" in error)) throw error;
    switch (error.code) {
      case "ERR_PARSE_ARGS_UNKNOWN_OPTION":
        return fail("An option is unknown");
      case "ERR_PARSE_ARGS_INVALID_OPTION_VALUE":
        return fail("An option has a missing or invalid value");
      case "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL":
        return fail("The daemon accepts named options only");
      default:
        throw error;
    }
  }
}

const values = daemonOptions();
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

const idleMinutes = values["idle-timeout"] === undefined ? undefined : Number(values["idle-timeout"]);
if (idleMinutes !== undefined && !(Number.isFinite(idleMinutes) && idleMinutes >= 0)) {
  fail("--idle-timeout needs a nonnegative number of minutes");
}

const colon = values.listen.lastIndexOf(":");
const port = Number(values.listen.slice(colon + 1));
if (colon < 0 || !Number.isInteger(port) || port < 0 || port > 65_535)
  fail("--listen needs a host and a port from 0 to 65535, such as 127.0.0.1:7420");
const hostname = values.listen.slice(0, colon).replace(/^\[(.*)\]$/, "$1");

let model: ModelChoice | undefined;
const explicitPi = values.model !== undefined || values.faux !== undefined || values["thread-host"] !== undefined;
if (values["no-pi"] && explicitPi) fail("--no-pi cannot be combined with --model, --faux or --thread-host");
if (values.model !== undefined && values.faux !== undefined) fail("--model and --faux exclude each other");
if (values.model !== undefined) {
  const slash = values.model.indexOf("/");
  if (slash <= 0 || slash === values.model.length - 1)
    fail("--model needs a provider and model ID in the form provider/id");
  model = { provider: values.model.slice(0, slash), id: values.model.slice(slash + 1) };
} else if (values.faux !== undefined) {
  model = { faux: resolve(values.faux) };
} else if (!values["no-pi"]) {
  model = { ...DEFAULT_MODEL, fallback: true };
}

const dataDir = resolve(values.data);
mkdirSync(dataDir, { recursive: true });

/** `--token`, else the token kept in `<data>/token`, made and kept on the first start. */
function token(): string {
  if (values.token !== undefined) return values.token;
  const file = join(dataDir, "token");
  if (existsSync(file)) {
    const kept = readFileSync(file, "utf8").trim();
    if (kept !== "") return kept;
  }
  const made = secret();
  writeFileSync(file, `${made}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return made;
}

process.env.PI_OFFLINE = "1";
process.env.PI_CODING_AGENT_DIR = resolve(dataDir, "pi-agent");

const userInit = resolve(values["user-init"] ?? join(values.config, "init.ts"));
if (values["user-init"] === undefined && writeStarterInit(userInit)) {
  process.stderr.write(`omfp: wrote the starter ${userInit} (the default flavor and the browser plugin)\n`);
}

const launched = takeLaunched(process.env);
// The command the service's unit named, kept from every command this daemon starts (DMN-2143).
const installed = takeInstalled(process.env);
const daemon = await startDaemon({
  dataDir,
  home: resolve(values.home),
  configDir: resolve(values.config),
  hostname,
  port,
  token: token(),
  workspaces: values.workspace.map((path) => resolve(path)),
  ...(values.web === undefined ? {} : { webDir: resolve(values.web) }),
  allowedOrigins: values["allowed-origin"],
  userInit,
  ...(values["no-pi"] ? { pi: false } : explicitPi && { pi: true }),
  ...(model === undefined ? {} : { model }),
  ...(values["thread-host"] === undefined ? {} : { threadHost: resolve(values["thread-host"]) }),
  ...(values["workspace-host"] === undefined ? {} : { workspaceHost: resolve(values["workspace-host"]) }),
  ...(idleMinutes === undefined ? {} : { idleTimeoutMs: idleMinutes * 60_000 }),
  log: (line) => process.stderr.write(`${line}\n`),
  ...(launched === undefined
    ? {}
    : {
        releases: {
          launched,
          restart: () => stop("an update", RESTART),
          relaunch: () => stop("a new installation", RELAUNCH),
          following: {
            // The installation's own daemon is the one its service's unit names, or the one on the default data
            // directory; a daemon started beside it is neither (D-43).
            own: installed !== undefined || dataDir === defaultDataDir(),
            ...(installed === undefined ? {} : { installed }),
            service: process.env.OMFP_SYSTEMD_SERVICE === "1",
            hostname: machine(),
          },
        },
      }),
});
process.stdout.write(`${daemon.url} ${daemon.token}\n`);
const page = daemon.url.replace(/^ws:/, "http:").replace(/\/api\/ws$/, "/");
process.stderr.write(`omfp: ${page}#token=${encodeURIComponent(daemon.token)}\n`);

let stopping = false;
/** Stops the daemon gracefully and exits with `code`; asked again, exits at once. */
function stop(why: string, code: number): void {
  if (stopping) {
    process.stderr.write(`omfp: ${why} again, exiting now\n`);
    process.exit(1);
  }
  stopping = true;
  setTimeout(() => {
    process.stderr.write(`omfp: not stopped within ${STOP_GRACE_MS} ms, exiting now\n`);
    // A launcher that waits for an update, or for the service to start another installation, still gets its word.
    process.exit(code === RESTART || code === RELAUNCH ? code : 1);
  }, STOP_GRACE_MS).unref();
  daemon.stop().then(
    () => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`${String(error)}\n`);
      process.exit(code === RESTART || code === RELAUNCH ? code : 1);
    },
  );
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop(signal, 0));
if (launched !== undefined) {
  process.send?.(READY);
  // Its launcher died without a word: a daemon nobody can stop or restart must not stay behind.
  process.on("disconnect", () => stop("the launcher is gone", 0));
}
