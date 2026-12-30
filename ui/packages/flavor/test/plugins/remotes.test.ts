/** Two real user hosts follow each other over loopback (UI-1726). */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { resultOf, within } from "../../../daemon/test/kernel/support.ts";
import type { RemoteIndex } from "../../src/widgets/remotes/types.ts";
import { FlavorDaemon } from "./daemon.ts";

async function follow(local: FlavorDaemon, name: string, remote: FlavorDaemon) {
  const origin = new URL(remote.test.daemon.url.replace(/^ws/, "http")).origin;
  const tokenFile = join(local.configDir, "peer-token");
  writeFileSync(tokenFile, remote.test.daemon.token);
  const config = { [name]: { origin, tokenFile } };
  writeFileSync(
    join(local.configDir, "init.ts"),
    `import { remotesPlugin } from "@omfp/flavor";
    export default (ctx) => { ctx.plugin(remotesPlugin, ${JSON.stringify(config)}); };`,
  );
  resultOf(await local.socket.request("workspaces.reload_init", {}));
  const { state } = resultOf(await local.socket.request("subscribe", { topic: "index" })) as {
    state: import("@omfp/protocol").IndexSnapshot;
  };
  expect(state.settings.shell?.threadsFooter).toBe("omfp:remotes");
  expect(state.widgets?.map((widget) => widget.name)).toContain("remotes");
  return origin;
}

async function index(local: FlavorDaemon, online: boolean): Promise<RemoteIndex> {
  const read = async () => {
    for (;;) {
      const result = resultOf(
        await local.socket.request("user.call", { method: "remotes.list", params: {} }),
      ) as RemoteIndex[];
      const row = result[0];
      if (row?.online === online && row.threads.length) {
        expect(result).toHaveLength(1);
        return row;
      }
    }
  };
  return within("remote index", read());
}

async function create(local: FlavorDaemon, title: string) {
  return resultOf(await local.socket.request("threads.create", { workspace: { id: local.workspaceId }, title })) as {
    id: string;
  };
}

// spec: UI-1726
test("reciprocal sidebars see only the peer's own index, retaining stale labels on disconnect", async () => {
  const a = await FlavorDaemon.start("export default () => {}");
  let b: FlavorDaemon | undefined;
  try {
    b = await FlavorDaemon.start("export default () => {}");
    const origin = await follow(a, "build", b);
    await follow(b, "docs", a);
    const first = await create(a, "Review");
    const second = await create(b, "Publish");
    const row = await index(a, true);
    expect(row).toMatchObject({
      name: "build",
      origin,
      threads: [{ id: second.id, title: "Publish", workspaceId: b.workspaceId }],
    });
    expect(row.workspaces).toContainEqual({ id: b.workspaceId, name: "alpha" });
    expect(row.workspaces).toHaveLength(2);
    expect(JSON.stringify(row)).not.toContain(b.test.daemon.token);
    expect(JSON.stringify(row)).not.toContain(b.test.dir);
    const reverse = await index(b, true);
    expect(reverse.threads.map((t) => t.id)).toEqual([first.id]);
    expect(reverse.workspaces).toContainEqual({ id: a.workspaceId, name: "alpha" });
    await b.stop();
    b = undefined;
    expect(await index(a, false)).toEqual({ ...row, online: false });
  } finally {
    await a.stop();
    await b?.stop();
  }
}, 15000);
