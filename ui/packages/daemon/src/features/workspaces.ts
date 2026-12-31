/**
 * Workspaces: `workspaces.list` (in the left column's order), `workspaces.create { name?, link? }` (a new folder
 * `<home>/<slug>`, DMN-930), `workspaces.update { workspaceId, name }` (renames; the folder stays), `workspaces.reorder
 * { workspaceId, beforeId? }` (DMN-281), `workspaces.rescan { workspaceId }` (DMN-932), `workspaces.remove
 * { workspaceId }` (forgets it, never deletes its folder, DMN-931) and `workspace.call { workspaceId, method, params }`,
 * which calls a method the workspace's `init.ts` or an eval defined, in its workspace host (`not_found` for a method it
 * does not define, answered from the host's last registry without a round trip). `createWorkspace` is also what
 * `threads.create` with `workspace: { new: … }` uses.
 */

import { existsSync, lstatSync, mkdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { type Empty, sidebarIds, type Workspace, type WorkspaceList } from "@omfp/protocol";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { uniqueName, type WorkspaceRuntime } from "../kernel/workspaces.ts";
import { RpcFailure } from "../rpc.ts";
import { saveRemotePositions } from "./settings.ts";

function reorder(k: KernelContext, id: string, before: string | undefined) {
  const { remoteIndexes: imports = [], remotePositions } = k.index.state.settings;
  if (!imports.length) return k.workspaces.reorder(id, before);
  const ids = sidebarIds(
    k.workspaces.list().map((w) => w.id),
    imports,
    remotePositions,
  );
  for (const key of [id, before]) {
    if (key !== undefined && !ids.includes(key)) throw new RpcFailure("not_found", `no workspace ${key}`);
  }
  if (id === before) throw new RpcFailure("bad_request", "a workspace cannot go before itself");
  ids.splice(ids.indexOf(id), 1);
  ids.splice(before === undefined ? ids.length : ids.indexOf(before), 0, id);
  const remote = new Set(imports);
  if (!remote.has(id))
    k.workspaces.reorder(
      id,
      ids.slice(ids.indexOf(id) + 1).find((key) => !remote.has(key)),
    );
  saveRemotePositions(k, new Map(imports.map((method) => [method, ids.indexOf(method)])));
}

export function install(k: KernelContext): void {
  k.methods.define("workspaces.list", async (_, { principal }): Promise<WorkspaceList> => {
    // An init file may be calling us while it loads. Only clients outside the plugin hosts can wait for it.
    if (principal.kind === "window" || principal.kind === "agent") await k.user.ready();
    return { workspaces: k.workspaces.list().map((workspace) => k.workspaces.dto(workspace)) };
  });
  k.methods.define("workspaces.create", (raw): Workspace => {
    const params = new Params("workspaces.create", raw);
    const name = params.optionalString("name");
    const link = params.optionalString("link");
    return k.workspaces.dto(
      createWorkspace(k, { ...(name === undefined ? {} : { name }), ...(link === undefined ? {} : { link }) }),
    );
  });
  k.methods.define("workspaces.update", (raw): Workspace => {
    const params = new Params("workspaces.update", raw);
    return k.workspaces.dto(k.workspaces.rename(params.string("workspaceId"), params.string("name")));
  });
  k.methods.define("workspaces.reorder", (raw): Empty => {
    const params = new Params("workspaces.reorder", raw);
    reorder(k, params.string("workspaceId"), params.optionalString("beforeId"));
    return {};
  });
  k.methods.define("workspaces.rescan", (raw): Workspace => {
    const params = new Params("workspaces.rescan", raw);
    return k.workspaces.dto(k.workspaces.rescan(params.string("workspaceId")));
  });
  k.methods.define("workspaces.remove", (raw): Empty => {
    const workspace = k.workspaces.require(new Params("workspaces.remove", raw).string("workspaceId"));
    if (k.threads.list().some((thread) => thread.workspace === workspace)) {
      throw new RpcFailure("conflict", `workspace ${workspace.name} still has threads; delete them first`);
    }
    k.workspaces.remove(workspace.id);
    return {};
  });
  k.methods.define("workspace.call", (raw, call) => {
    const params = new Params("workspace.call", raw);
    const workspace = k.workspaces.require(params.string("workspaceId"));
    return workspace.call(params.string("method"), params.raw("params") ?? null, {
      client: call.client,
      window: call.connection,
    });
  });
}

/** What a new workspace is made of. */
export interface NewWorkspace {
  /** Its unique name (`conflict` when taken); default: `fallbackName`, else the linked folder's, else `workspace`. */
  name?: string;
  /** An existing directory linked into the new folder (a symlink named after it); checked before anything is made. */
  link?: string;
  /** The name to make unique when `name` is absent (`threads.create` passes the thread's title or first words). */
  fallbackName?: string;
}

/**
 * Makes a new workspace (DMN-930): a new folder `<home>/<slug of its name>` (`-2`, `-3`, … when taken; an existing
 * folder is never recorded as one), with the symlink to `link` when given, registered
 * and started. A failure after the folder was made removes it (links in it are unlinked, never followed).
 */
export function createWorkspace(k: KernelContext, spec: NewWorkspace): WorkspaceRuntime {
  const home = k.paths.home;
  if (home === undefined) throw new RpcFailure("bad_request", "this daemon has no workspaces root (--home)");
  const target = spec.link === undefined ? undefined : existingDirectory(spec.link);
  const taken = (candidate: string) => k.workspaces.list().some((workspace) => workspace.name === candidate);
  let name: string;
  if (spec.name !== undefined) {
    name = spec.name.trim();
    if (name === "") throw new RpcFailure("bad_request", "a workspace name cannot be empty");
    if (taken(name)) throw new RpcFailure("conflict", `a workspace is already named ${JSON.stringify(name)}`);
  } else {
    const base = (spec.fallbackName ?? (target === undefined ? "" : basename(target))).trim();
    name = uniqueName(base === "" ? "workspace" : base, taken);
  }
  mkdirSync(home, { recursive: true });
  const slug = uniqueName(slugify(name), (candidate) => entryExists(join(home, candidate)), "-");
  const folder = join(home, slug);
  mkdirSync(folder);
  try {
    if (target !== undefined) {
      const entry = uniqueName(basename(target), (candidate) => entryExists(join(folder, candidate)), "-");
      symlinkSync(target, join(folder, entry));
    }
    return k.workspaces.create(folder, name);
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}

/** A folder name made of `name` (port of the Rust daemon's `names::slugify`): lowercase ASCII words joined by `-`. */
export function slugify(name: string): string {
  let slug = "";
  for (const character of name) {
    if (slug.length === 40) break;
    if (/^[A-Za-z0-9]$/.test(character)) slug += character.toLowerCase();
    else if (slug !== "" && !slug.endsWith("-")) slug += "-";
  }
  slug = slug.replace(/-+$/, "");
  return slug === "" ? "workspace" : slug;
}

/** The absolute path of an existing directory (`~` expanded); `bad_request` otherwise. */
export function existingDirectory(path: string): string {
  const expanded = path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
  const absolute = resolve(expanded);
  if (!existsSync(absolute) || !statSync(absolute).isDirectory()) {
    throw new RpcFailure("bad_request", `${path} is not a directory`);
  }
  return absolute;
}

/** Whether something (a dangling link included) is at `path`. */
function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
