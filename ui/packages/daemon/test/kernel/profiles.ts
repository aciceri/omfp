/** Native profile fixtures and live swarm assertions (DMN-1735, DMN-1754). */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SwarmView } from "@omfp/protocol";
import type { DaemonOptions } from "../../src/kernel/daemon.ts";
import { type client, testDaemon, testDaemonPaths } from "./support.ts";

export function installProfiles(dir: string, workspace: string) {
  const home = join(dir, "home"),
    work = join(dir, "work");
  for (const path of [home, work]) mkdirSync(path, { mode: 0o700 });
  const common = {
    command: [process.execPath],
    workspaces: [workspace],
    access: "full",
    tools: "native",
    slots: 1,
    login: "approved@example.invalid",
  };
  const claude = {
    ...common,
    id: "Work",
    account: "business",
    kind: "claude",
    home: work,
    sdk: fileURLToPath(new URL("../fixtures/claude-sdk.ts", import.meta.url)),
  };
  const codex = {
    ...common,
    id: "Home",
    account: "personal",
    kind: "codex",
    home,
    command: [process.execPath, fileURLToPath(new URL("../fixtures/codex-peer.ts", import.meta.url)), "normal"],
  };
  const antigravity = {
    ...codex,
    kind: "antigravity",
    login: undefined,
    command: [fileURLToPath(new URL("../fixtures/antigravity-peer.ts", import.meta.url))],
  };
  const write = (profiles: readonly unknown[], node = "local") =>
    writeFileSync(join(dir, "harnesses.json"), JSON.stringify({ version: 1, node, profiles }));
  write([claude, codex]);
  return { claude, codex, antigravity, write };
}

export function configured() {
  const paths = testDaemonPaths();
  const alpha = join(paths.dir, "alpha");
  return {
    paths,
    ...installProfiles(paths.dir, alpha),
    hooks() {
      const dir = join(alpha, ".omfp");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "init.ts"),
        `export default ctx=>{
        ctx.on("tool/before",({tool})=>tool==="task"?{ask:"Ask for a reviewer"}:undefined);
        ctx.on("tool/before",({tool,args})=>tool==="omfp_eval"?(args.code.includes("protected")?"deny":{ask:"Owner approval required"}):undefined);
      }`,
      );
    },
    launch: (
      pi = false,
      options: Pick<DaemonOptions, "clock" | "idleTimeoutMs" | "features" | "userInit" | "pi" | "log"> = {},
    ) =>
      testDaemon(
        {
          configDir: paths.dir,
          workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
          threadHost: new URL(pi ? "../../src/hosts/thread.ts" : "../fixtures/missing-host.ts", import.meta.url),
          ...(pi && { model: { faux: fileURLToPath(new URL("../subagents/faux-subagents.ts", import.meta.url)) } }),
          timing: { deadlineMs: 5000, heartbeatMs: 2000, maxRestarts: 1, restartWindowMs: 30000 },
          ...options,
        },
        paths,
      ),
  };
}

export async function waitFor(
  c: ReturnType<typeof client>,
  runId: string,
  ready: (v: SwarmView) => boolean,
  deadlineMs = 12000,
) {
  const start = performance.now();
  for (;;) {
    const view = await c.call("swarms.get", { runId });
    if (ready(view)) return view;
    if (performance.now() - start > deadlineMs)
      throw new Error(
        `The swarm did not reach its expected state. Tasks ended at ${JSON.stringify(view.jobs.map((j) => j.step))}`,
      );
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
