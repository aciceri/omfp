#!/usr/bin/env bun
/**
 * The daemon for the client's transport suite (`just test-ts`, TST-030), on `127.0.0.1:0` with fake thread and
 * workspace hosts. It takes the data directory as its only argument and uses `<data>/home` for workspaces.
 *
 * It prints `<websocket url> <token>` on one line and serves until SIGINT or SIGTERM.
 *
 * ```sh
 * bun packages/daemon/test/support/transport-daemon.ts <data-dir>
 * ```
 */

import { join, resolve } from "node:path";
import { startDaemon } from "../../src/index.ts";

const argument = process.argv[2];
if (argument === undefined || argument === "") {
  process.stderr.write("usage: transport-daemon.ts <data-dir>\n");
  process.exit(2);
}
const dataDir = resolve(argument);

// pi reads these process-wide; the fake hosts never load pi, but nothing must reach the developer's own.
process.env.PI_OFFLINE = "1";
process.env.PI_CODING_AGENT_DIR = join(dataDir, "pi-agent");

const daemon = await startDaemon({
  dataDir,
  home: join(dataDir, "home"),
  model: { provider: "fake", id: "fake" },
  threadHost: new URL("../fixtures/fake-thread-host.ts", import.meta.url),
  workspaceHost: new URL("../fixtures/fake-workspace-host.ts", import.meta.url),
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
