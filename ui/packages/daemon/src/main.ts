#!/usr/bin/env bun
/**
 * Command line of the TypeScript daemon (#396):
 *
 * ```sh
 * bun packages/daemon/src/main.ts --data <dir> [--listen <host:port>] [--web <dir>] [--workspace <dir>]…
 *   [--allowed-origin <origin>]… [--user-init <file>] [--token <token>] [--model <provider/id> | --faux <module>]
 *   [--thread-host <module>] [--workspace-host <module>]
 * ```
 *
 * It sets `PI_OFFLINE=1` and `PI_CODING_AGENT_DIR=<data>/pi-agent` before any host starts (pi reads them process-wide),
 * starts the daemon, prints `ws://<host>:<port>/api/ws <token>` on one line (as the Rust `test_daemon` example does, so
 * the client transport suite can run against it), and serves until SIGINT or SIGTERM. `--allowed-origin` lets pages of
 * that exact origin open a WebSocket besides the daemon's own; `--user-init` is loaded in every workspace host before
 * the workspace's `.omfp/init.ts` (no default); `--thread-host` and `--workspace-host` replace the hosts' modules
 * (tests run fakes).
 */

import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { ModelChoice } from "./contracts.ts";
import { startDaemon } from "./kernel/daemon.ts";

const USAGE =
  "usage: main.ts --data <dir> [--listen <host:port>] [--web <dir>] [--workspace <dir>]… " +
  "[--allowed-origin <origin>]… [--user-init <file>] [--token <token>] [--model <provider/id> | --faux <module>] " +
  "[--thread-host <module>] [--workspace-host <module>]";

function fail(message: string): never {
  process.stderr.write(`${message}\n${USAGE}\n`);
  process.exit(2);
}

const { values } = parseArgs({
  options: {
    data: { type: "string" },
    listen: { type: "string", default: "127.0.0.1:0" },
    web: { type: "string" },
    workspace: { type: "string", multiple: true, default: [] },
    "allowed-origin": { type: "string", multiple: true, default: [] },
    "user-init": { type: "string" },
    token: { type: "string" },
    model: { type: "string" },
    faux: { type: "string" },
    "thread-host": { type: "string" },
    "workspace-host": { type: "string" },
  },
  strict: true,
});

if (values.data === undefined) fail("--data is required");
const dataDir = resolve(values.data);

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
}

process.env.PI_OFFLINE = "1";
process.env.PI_CODING_AGENT_DIR = resolve(dataDir, "pi-agent");

const daemon = await startDaemon({
  dataDir,
  hostname,
  port,
  workspaces: values.workspace.map((path) => resolve(path)),
  ...(values.token === undefined ? {} : { token: values.token }),
  ...(values.web === undefined ? {} : { webDir: resolve(values.web) }),
  allowedOrigins: values["allowed-origin"],
  ...(values["user-init"] === undefined ? {} : { userInit: resolve(values["user-init"]) }),
  ...(model === undefined ? {} : { model }),
  ...(values["thread-host"] === undefined ? {} : { threadHost: resolve(values["thread-host"]) }),
  ...(values["workspace-host"] === undefined ? {} : { workspaceHost: resolve(values["workspace-host"]) }),
  log: (line) => process.stderr.write(`${line}\n`),
});
process.stdout.write(`${daemon.url} ${daemon.token}\n`);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    daemon.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        process.stderr.write(`${String(error)}\n`);
        process.exit(1);
      },
    );
  });
}
