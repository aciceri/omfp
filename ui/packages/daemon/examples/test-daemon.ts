#!/usr/bin/env bun
/**
 * The daemon the TypeScript client's transport suite runs against (`just test-ts`, TST-030), in place of the Rust
 * daemon's `test_daemon` example: the TypeScript daemon on `127.0.0.1:0` with the fake thread and workspace hosts of the
 * kernel tests, its data in the directory given as the only argument and its workspaces root in `<data>/home`.
 *
 * It prints `<websocket url> <token>` on one line and serves until SIGINT or SIGTERM.
 *
 * ```sh
 * bun packages/daemon/examples/test-daemon.ts <data-dir>
 * ```
 */

import { join, resolve } from "node:path";
import { startDaemon } from "../src/index.ts";

const argument = process.argv[2];
if (argument === undefined || argument === "") {
  process.stderr.write("usage: test-daemon.ts <data-dir>\n");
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
  threadHost: new URL("../test/fixtures/fake-thread-host.ts", import.meta.url),
  workspaceHost: new URL("../test/fixtures/fake-workspace-host.ts", import.meta.url),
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
