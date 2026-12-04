#!/usr/bin/env bun
/**
 * Command line of the omfp daemon (#396):
 *
 * ```sh
 * bun packages/daemon/src/main.ts [--data <dir>] [--home <dir>] [--config <dir>] [--listen <host:port>] [--web <dir>]
 *   [--workspace <dir>]… [--allowed-origin <origin>]… [--user-init <file>] [--token <token>]
 *   [--model <provider/id> | --faux <module>] [--thread-host <module>] [--workspace-host <module>]
 *   [--idle-timeout <minutes>]
 * ```
 *
 * Its default places (`places.ts`, DMN-1410): data `$XDG_DATA_HOME/omfp` (else `~/.local/share/omfp`), workspaces
 * root `~/.omfp` (every visible directory in it is a workspace, plus each `--workspace`; created if missing), config
 * folder `$XDG_CONFIG_HOME/omfp` (else `~/.config/omfp`: `theme.css`, and the user init file `init.ts` unless
 * `--user-init` names another: the settings are declared there with `ctx.settings`, no other config file is read; on
 * the first run, when it is missing and `--user-init` names none, the starter `init.ts` loading the default flavor and
 * the browser plugin is written there, `kernel/starter.ts`), listening on `127.0.0.1:7420`. The token is `--token`, else the one kept in
 * `<data>/token` (made on the first start), so the UI's URL stays the same across restarts.
 *
 * It sets `PI_OFFLINE=1` and `PI_CODING_AGENT_DIR=<data>/pi-agent` before any host starts (pi reads them where no
 * `agentDir` is passed; every host gets them, DMN-1274), imports once the MCP credentials older versions' threads wrote
 * to pi's default agent directory (DMN-1276, `features/mcp/legacy-auth.ts`), starts the daemon, prints `ws://<host>:<port>/api/ws <token>` on one line of stdout (as the Rust `test_daemon`
 * example does, so the client transport suite can run against it) and the UI's URL with `#token=` on stderr, and
 * serves until SIGINT or SIGTERM. Without `--model` or `--faux`, new threads use `anthropic/claude-opus-5-5`.
 * `--allowed-origin` lets pages of that exact origin open a WebSocket besides the daemon's own; `--thread-host` and
 * `--workspace-host` replace the hosts' modules (tests run fakes); `--idle-timeout` is how long a thread's host that
 * nobody watches and has nothing to do keeps running (DMN-034; default 15, `0` never stops one).
 *
 * The first SIGINT or SIGTERM stops the daemon gracefully (DMN-1120, DMN-1071: no new connections, interrupted turns
 * marked, hosts stopped, store closed) and exits 0; a second signal, or a stop still running after 10 s, exits at once.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { ModelChoice } from "./contracts.ts";
import { piDefaultAgentDir } from "./features/mcp/legacy-auth.ts";
import { startDaemon } from "./kernel/daemon.ts";
import { secret } from "./kernel/ids.ts";
import { writeStarterInit } from "./kernel/starter.ts";
import { DEFAULT_MODEL } from "./pi/models.ts";
import { defaultConfigDir, defaultDataDir, defaultHome } from "./places.ts";

const USAGE =
  "usage: main.ts [--data <dir>] [--home <dir>] [--config <dir>] [--listen <host:port>] [--web <dir>] " +
  "[--workspace <dir>]… [--allowed-origin <origin>]… [--user-init <file>] [--token <token>] " +
  "[--model <provider/id> | --faux <module>] " +
  "[--thread-host <module>] [--workspace-host <module>] [--idle-timeout <minutes>]";

/** How long a graceful stop may take before the process exits anyway (DMN-1122). */
const STOP_GRACE_MS = 10_000;

function fail(message: string): never {
  process.stderr.write(`${message}\n${USAGE}\n`);
  process.exit(2);
}

// `just serve -- --data …` hands the daemon a `--` separator before the user's arguments: there are no
// positional arguments, so a lone `--` is dropped rather than turning every option after it into one.
const { values } = parseArgs({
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
    model: { type: "string" },
    faux: { type: "string" },
    "thread-host": { type: "string" },
    "workspace-host": { type: "string" },
    "idle-timeout": { type: "string" },
  },
  strict: true,
});

const dataDir = resolve(values.data);
mkdirSync(dataDir, { recursive: true });

const idleMinutes = values["idle-timeout"] === undefined ? undefined : Number(values["idle-timeout"]);
if (idleMinutes !== undefined && !(Number.isFinite(idleMinutes) && idleMinutes >= 0)) {
  fail(`--idle-timeout ${values["idle-timeout"]}: not a number of minutes`);
}

const colon = values.listen.lastIndexOf(":");
const port = Number(values.listen.slice(colon + 1));
if (colon < 0 || !Number.isInteger(port) || port < 0 || port > 65_535) fail(`--listen ${values.listen}: not host:port`);
const hostname = values.listen.slice(0, colon).replace(/^\[(.*)\]$/, "$1");

let model: ModelChoice | undefined;
if (values.model !== undefined && values.faux !== undefined) fail("--model and --faux exclude each other");
if (values.model !== undefined) {
  const slash = values.model.indexOf("/");
  if (slash <= 0 || slash === values.model.length - 1) fail(`--model ${values.model}: not provider/id`);
  model = { provider: values.model.slice(0, slash), id: values.model.slice(slash + 1) };
} else if (values.faux !== undefined) {
  model = { faux: resolve(values.faux) };
} else {
  model = DEFAULT_MODEL;
}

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

const legacyAgentDir = piDefaultAgentDir(process.env.PI_CODING_AGENT_DIR);
process.env.PI_OFFLINE = "1";
process.env.PI_CODING_AGENT_DIR = resolve(dataDir, "pi-agent");

const userInit = resolve(values["user-init"] ?? join(values.config, "init.ts"));
if (values["user-init"] === undefined && writeStarterInit(userInit)) {
  process.stderr.write(`omfp: wrote the starter ${userInit} (the default flavor and the browser plugin)\n`);
}

const daemon = await startDaemon({
  dataDir,
  legacyAgentDir,
  home: resolve(values.home),
  configDir: resolve(values.config),
  hostname,
  port,
  token: token(),
  workspaces: values.workspace.map((path) => resolve(path)),
  ...(values.web === undefined ? {} : { webDir: resolve(values.web) }),
  allowedOrigins: values["allowed-origin"],
  userInit,
  ...(model === undefined ? {} : { model }),
  ...(values["thread-host"] === undefined ? {} : { threadHost: resolve(values["thread-host"]) }),
  ...(values["workspace-host"] === undefined ? {} : { workspaceHost: resolve(values["workspace-host"]) }),
  ...(idleMinutes === undefined ? {} : { idleTimeoutMs: idleMinutes * 60_000 }),
  log: (line) => process.stderr.write(`${line}\n`),
});
process.stdout.write(`${daemon.url} ${daemon.token}\n`);
const page = daemon.url.replace(/^ws:/, "http:").replace(/\/api\/ws$/, "/");
process.stderr.write(`omfp: ${page}#token=${encodeURIComponent(daemon.token)}\n`);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) {
      process.stderr.write(`omfp: ${signal} again, exiting now\n`);
      process.exit(1);
    }
    stopping = true;
    setTimeout(() => {
      process.stderr.write(`omfp: not stopped within ${STOP_GRACE_MS} ms, exiting now\n`);
      process.exit(1);
    }, STOP_GRACE_MS).unref();
    daemon.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        process.stderr.write(`${String(error)}\n`);
        process.exit(1);
      },
    );
  });
}
