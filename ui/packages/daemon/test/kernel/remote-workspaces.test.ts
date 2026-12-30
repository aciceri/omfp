/** Two user init files importing a single workspace from each other (PRT-633, UI-1726). */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RemoteWorkspaceIndex, Settings, WorkspaceList } from "@omfp/protocol";
import { RawSocket, removeDir, resultOf, testDaemon, testDaemonPaths, within } from "./support.ts";

async function start() {
  const paths = testDaemonPaths();
  const userInit = join(paths.dir, "init.ts");
  writeFileSync(userInit, "export default () => {}");
  const test = await testDaemon(
    { userInit, workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url) },
    paths,
  );
  const socket = await RawSocket.ready(test.daemon);
  const { workspaces } = resultOf(await socket.request("workspaces.list", {})) as WorkspaceList;
  for (const { id, name } of workspaces) {
    resultOf(await socket.request("threads.create", { workspace: { id }, title: `${name} only` }));
  }
  return {
    test,
    socket,
    userInit,
    workspaces,
    async stop() {
      socket.close();
      await test.stop();
      removeDir(test);
    },
  };
}
type Side = Awaited<ReturnType<typeof start>>;
async function follow(local: Side, peer: Side, name: string) {
  const origin = new URL(peer.test.daemon.url.replace(/^ws/, "http")).origin;
  const tokenFile = join(local.test.dir, "peer-token");
  writeFileSync(tokenFile, peer.test.daemon.token);
  writeFileSync(
    local.userInit,
    `export default ctx=>{ctx.workspaces.remote("${name}",${JSON.stringify({ machine: "peer", origin, tokenFile })});}`,
  );
  resultOf(await local.socket.request("workspaces.reload_init", {}));
  const settings = resultOf(await local.socket.request("settings.get", {})) as Settings;
  expect(settings.error).toBeNull();
  const [method] = settings.remoteIndexes ?? [];
  if (!method) throw new Error("Missing remote import");
  return async (online: boolean) => {
    const read = async () => {
      for (;;) {
        const index = resultOf(await local.socket.request("user.call", { method, params: {} })) as RemoteWorkspaceIndex;
        if (index.online === online) return index;
      }
    };
    return within("remote workspace", read());
  };
}

// spec: PRT-633, UI-1726
test("reciprocal imports expose one native workspace each, not paths, credentials or other imports", async () => {
  const a = await start();
  let b: Side | undefined;
  try {
    b = await start();
    const first = await follow(a, b, "alpha");
    const second = await follow(b, a, "beta");
    const row = await first(true);
    expect(row.workspaceId).toBe(b.workspaces.find((w) => w.name === "alpha")?.id);
    expect(row.threads.map((t) => t.title)).toEqual(["alpha only"]);
    expect((await second(true)).threads.map((t) => t.title)).toEqual(["beta only"]);
    expect(JSON.stringify(row)).not.toContain(b.test.daemon.token);
    expect(JSON.stringify(row)).not.toContain(b.test.dir);
    await b.stop();
    b = undefined;
    expect(await first(false)).toEqual({ ...row, online: false });
  } finally {
    await a.stop();
    await b?.stop();
  }
}, 15000);
