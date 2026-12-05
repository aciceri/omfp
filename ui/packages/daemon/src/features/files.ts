/**
 * Files: `workspaces.read_file` (DMN-1443, DMN-310, DMN-311, DMN-315), `workspaces.write_file` (DMN-090, DMN-313),
 * `workspaces.find_file` (DMN-1444, DMN-312; files the given thread's tool cards name rank first),
 * `workspaces.git_roots` (DMN-1446), `fs.complete` (DMN-021) and the raw bytes route
 * `<fileBase>/<workspaceId>/<path>` (DMN-250..DMN-255, DMN-314). The work is in `files/`.
 */

import { homedir } from "node:os";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { complete } from "./files/complete.ts";
import { readFile, writeFile } from "./files/files.ts";
import { findFile, namedFiles } from "./files/find.ts";
import { serveRaw } from "./files/raw.ts";
import { gitRoots } from "./files/trees.ts";

export function install(k: KernelContext): void {
  const folder = (params: Params) => k.workspaces.require(params.string("workspaceId")).row.path;

  k.methods.define("workspaces.read_file", (raw) => {
    const params = new Params("workspaces.read_file", raw);
    return readFile(
      folder(params),
      params.string("path"),
      params.optionalString("knownHash"),
      params.optionalString("knownHeadHash"),
    );
  });

  k.methods.define("workspaces.write_file", (raw) => {
    const params = new Params("workspaces.write_file", raw);
    return writeFile(
      folder(params),
      params.string("path"),
      params.string("content"),
      params.optionalString("expectedHash"),
    );
  });

  k.methods.define("workspaces.find_file", async (raw) => {
    const params = new Params("workspaces.find_file", raw);
    const path = folder(params);
    const threadId = params.optionalString("threadId");
    let mentioned = new Set<string>();
    if (threadId !== undefined) {
      const thread = k.threads.require(threadId);
      await thread.hydrate();
      mentioned = namedFiles(thread.state);
    }
    return findFile(path, params.string("query"), mentioned, params.optionalBoolean("fuzzy") ?? false);
  });

  k.methods.define("workspaces.git_roots", async (raw) => {
    const params = new Params("workspaces.git_roots", raw);
    return { paths: await gitRoots(folder(params)) };
  });

  k.methods.define("fs.complete", async (raw) => {
    const params = new Params("fs.complete", raw);
    return { entries: await complete(params.string("path"), homedir()) };
  });

  k.http.route(k.http.fileBase, (request, rest) => serveRaw(request, rest, (id) => k.workspaces.get(id)?.row.path));
}
