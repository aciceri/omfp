/**
 * Workspace files: read and write the working copy, delegate provider-aware search, base snapshots and path
 * completion to the declaring host, serve raw bytes and take the files a window attaches (DMN-090, DMN-250,
 * DMN-1470..DMN-1475, DMN-2093).
 */

import { homedir } from "node:os";
import type { FileCandidates, PathEntry } from "@omfp/protocol";
import { VcsMethods } from "../contracts.ts";
import type { KernelContext, Principal } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import type { WorkspaceRuntime } from "../kernel/workspaces.ts";
import type { BaseAnswer, BaseRequest, FindRequest } from "../workspace/vcs-host.ts";
import { complete } from "./files/complete.ts";
import { type BaseLookup, readFile, writeFile } from "./files/files.ts";
import { findFile, namedFiles } from "./files/find.ts";
import { type RawBase, serveRaw } from "./files/raw.ts";
import { receiveUpload } from "./files/upload.ts";

/** Wait for the init declarations before serving a client, but not when init code itself is the caller. */
async function hasProviders(workspace: WorkspaceRuntime, caller?: Principal): Promise<boolean> {
  if (caller?.kind !== "workspace" && caller?.kind !== "user" && workspace.host.state !== "running") {
    await workspace.host.start().catch(() => {});
  }
  return workspace.host.state === "running" && workspace.registry.vcs === true;
}

async function baseIn(workspace: WorkspaceRuntime, params: BaseRequest): Promise<BaseAnswer | undefined> {
  return (await workspace.callHost(VcsMethods.base, params)) as BaseAnswer | undefined;
}

async function rawBase(workspace: WorkspaceRuntime, full: string, keep: number): Promise<RawBase | undefined> {
  if (!(await hasProviders(workspace))) return undefined;
  const answer = await baseIn(workspace, { full, keep, raw: true });
  const token = answer?.token;
  if (answer?.data === undefined || token === undefined) return undefined;
  const close = () => {
    void workspace.callHost(VcsMethods.close, token).catch(() => {});
  };
  return {
    ...answer.data,
    close,
    stream: () =>
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = (await workspace.callHost(VcsMethods.pull, token)) as Uint8Array | null;
            if (chunk === null) controller.close();
            else controller.enqueue(chunk);
          } catch (error) {
            close();
            controller.error(error);
          }
        },
        cancel: close,
      }),
  };
}

export function install(k: KernelContext): void {
  const workspaceOf = (params: Params) => k.workspaces.require(params.string("workspaceId"));

  k.methods.define("workspaces.read_file", (raw, { principal }) => {
    const params = new Params("workspaces.read_file", raw);
    const workspace = workspaceOf(params);
    const lookup: BaseLookup = async (full, keep) => {
      if (!(await hasProviders(workspace, principal))) return undefined;
      return baseIn(workspace, { full, ...(keep === undefined ? {} : { keep }) }).catch(() => undefined);
    };
    return readFile(
      workspace.row.path,
      params.string("path"),
      params.optionalString("knownHash"),
      params.optionalString("knownBaseHash"),
      lookup,
    );
  });

  k.methods.define("workspaces.write_file", (raw) => {
    const params = new Params("workspaces.write_file", raw);
    return writeFile(
      workspaceOf(params).row.path,
      params.string("path"),
      params.string("content"),
      params.optionalString("expectedHash"),
    );
  });

  k.methods.define("workspaces.find_file", async (raw, { principal }) => {
    const params = new Params("workspaces.find_file", raw);
    const workspace = workspaceOf(params);
    const threadId = params.optionalString("threadId");
    let mentioned = new Set<string>();
    if (threadId !== undefined) {
      const thread = k.threads.require(threadId);
      await thread.hydrate();
      mentioned = namedFiles(thread.state);
    }
    const query = params.string("query");
    const fuzzy = params.optionalBoolean("fuzzy") ?? false;
    if (await hasProviders(workspace, principal)) {
      return (await workspace.callHost(VcsMethods.find, {
        query,
        fuzzy,
        mentioned: [...mentioned],
      } satisfies FindRequest)) as FileCandidates;
    }
    return findFile(workspace.row.path, query, mentioned, fuzzy);
  });

  k.methods.define("fs.complete", async (raw, { principal }) => {
    const params = new Params("fs.complete", raw);
    const path = params.string("path");
    const workspaceId = params.optionalString("workspaceId");
    if (workspaceId !== undefined) {
      const workspace = k.workspaces.require(workspaceId);
      if (await hasProviders(workspace, principal)) {
        return { entries: (await workspace.callHost(VcsMethods.complete, path)) as PathEntry[] };
      }
    } else {
      if (principal.kind !== "user" && principal.kind !== "workspace") await k.user.ready();
      if (k.user.registry.vcs === true) {
        const entries = await k.user.callHost(VcsMethods.complete, path).catch(() => undefined);
        if (entries !== undefined) return { entries: entries as PathEntry[] };
      }
    }
    return { entries: await complete(path, homedir()) };
  });

  k.http.route(k.http.fileBase, (request, rest) => {
    if (request.method === "PUT" && k.workspaces.get(rest) !== undefined)
      return receiveUpload(request, k.paths.dataDir);
    return serveRaw(request, rest, (id) => {
      const workspace = k.workspaces.get(id);
      return workspace === undefined
        ? undefined
        : { folder: workspace.row.path, base: (full, keep) => rawBase(workspace, full, keep) };
    });
  });
}
