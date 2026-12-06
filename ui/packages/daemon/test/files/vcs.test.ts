/** Provider registration and file operations through real workspace and user hosts (DMN-1460..DMN-1465). */

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileCandidates, FileContent, PathCompletions, WorkspaceList } from "@omfp/protocol";
import { sha1 } from "../../src/features/files/files.ts";
import { removeDir, resultOf, testDaemon } from "../kernel/support.ts";
import { hello } from "./support.ts";

const WORKSPACE_HOST = new URL("../../src/hosts/workspace.ts", import.meta.url);

const INIT = `
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

function provider(label, inventory) {
  return {
    root(dir) {
      for (let at = dir; ; at = dirname(at)) {
        if (existsSync(join(at, ".sample-vcs"))) return at;
        if (dirname(at) === at) return undefined;
      }
    },
    files() { return inventory; },
    base(_root, path) {
      if (path === "large.dat") {
        return () => new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(label.repeat(100_000)));
            controller.close();
          },
        });
      }
      if (path !== "changed.txt" && path !== "deleted/sub/file.txt") return undefined;
      return () => new Blob([label]).stream();
    },
  };
}

export default (ctx) => {
  const decline = ctx.vcs.define("decline", { ...provider("never", []), root: () => undefined });
  const remove = ctx.vcs.define("first", provider("old", ["changed.txt"]));
  const removeSecond = ctx.vcs.define("second", provider("older", ["other.txt"]));
  ctx.methods.define("vcs.drop", remove);
  ctx.methods.define("vcs.drop_rest", async () => {
    await decline();
    await removeSecond();
  });
};
`;

// spec: DMN-1460, DMN-1461, DMN-1462, DMN-1463, DMN-1464
test("the first provider to claim the path wins; disposal reveals the next provider", async () => {
  const configDir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-vcs-")));
  const userInit = join(configDir, "init.ts");
  writeFileSync(userInit, INIT);
  const daemon = await testDaemon({ workspaceHost: WORKSPACE_HOST, configDir, userInit });
  const { socket, hello: info } = await hello(daemon.daemon);
  try {
    const folder = daemon.workspaces[0] ?? "";
    const tree = join(folder, "nested", "tree");
    mkdirSync(tree, { recursive: true });
    for (const [name, content] of Object.entries({ ".sample-vcs": "", "changed.txt": "new", "other.txt": "other" })) {
      writeFileSync(join(tree, name), content);
    }
    writeFileSync(join(folder, ".hidden", "hidden.txt"), "not listed");
    writeFileSync(join(folder, "plain.txt"), "listed");
    const { workspaces } = resultOf(await socket.request("workspaces.list", {})) as WorkspaceList;
    const workspaceId = workspaces.find(({ name }) => name === "alpha")?.id ?? "";
    const call = async (method: string, params: Record<string, unknown>) =>
      resultOf(await socket.request(method, { workspaceId, ...params }));
    const found = (await call("workspaces.find_file", { query: "", fuzzy: true })) as FileCandidates;
    expect(found.candidates.map(({ path }) => path)).toEqual(["plain.txt", "nested/tree/changed.txt"]);
    const file = (await call("workspaces.read_file", { path: "nested/tree/changed.txt" })) as FileContent;
    expect(file).toMatchObject({ root: "tree", content: "new", base: "old", baseHash: sha1("old") });
    expect(await call("workspaces.read_file", { path: "plain.txt" })).not.toHaveProperty("root");

    const raw = `http://127.0.0.1:${daemon.daemon.port}${info.fileBase}/${workspaceId}`;
    const deleted = await fetch(`${raw}/nested/tree/deleted/sub/file.txt?rev=base`);
    expect(deleted.headers.get("etag")).toBe(`"${sha1("old")}"`);
    expect(await deleted.text()).toBe("old");
    expect((await fetch(`${raw}/plain.txt?rev=base`)).status).toBe(404);
    const large = await fetch(`${raw}/nested/tree/large.dat?rev=base`);
    expect(large.status).toBe(200);
    expect(sha1(new Uint8Array(await large.arrayBuffer()))).toBe(sha1("old".repeat(100_000)));
    // Without a workspace this completion comes from the user's init, loaded in the user host.
    const completed = resultOf(await socket.request("fs.complete", { path: `${tree}/../` })) as PathCompletions;
    expect(completed.entries).toEqual([{ name: "tree", path: tree, isVcsRoot: true }]);

    await call("workspace.call", { method: "vcs.drop" });
    const refreshed = (await call("workspaces.find_file", { query: "", fuzzy: true })) as FileCandidates;
    expect(refreshed.candidates.map(({ path }) => path)).toEqual(["plain.txt", "nested/tree/other.txt"]);
    expect(await call("workspaces.read_file", { path: "nested/tree/changed.txt" })).toMatchObject({ base: "older" });

    await call("workspace.call", { method: "vcs.drop_rest" });
    const plain = (await call("workspaces.find_file", { query: "", fuzzy: true })) as FileCandidates;
    expect(plain.candidates.map(({ path }) => path)).toEqual([
      "plain.txt",
      "nested/tree/changed.txt",
      "nested/tree/other.txt",
    ]);
    const scoped = (await call("fs.complete", { path: `${tree}/../` })) as PathCompletions;
    expect(scoped.entries).toEqual([{ name: "tree", path: tree, isVcsRoot: false }]);
    expect(await call("workspaces.read_file", { path: "nested/tree/changed.txt" })).not.toHaveProperty("root");
  } finally {
    socket.close();
    await daemon.stop();
    removeDir(daemon);
    rmSync(configDir, { recursive: true, force: true });
  }
});
