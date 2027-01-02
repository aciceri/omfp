/**
 * Views (#396): the `views/<workspaceId>` topics built from each workspace's registry (`features/views/hub.ts`), the
 * live edits of their manifest — `views.set` (DMN-977, DMN-364), `views.mount`, `views.mount_update`, `views.unmount`
 * (DMN-1275) — which never write a file and last until the workspace's next `workspaces.reload_init`, `views.reset`
 * (PRT-457) or change of its declared views (decision 5: declarations are owned by code), across daemon restarts
 * (DMN-1350: the hub stores them, and the code of live mounts stays in `<data>/mounts`), and `workspaces.reload_init`,
 * which evaluates the workspace's init files again (Emacs' `load-file`: editing them does nothing by itself), forgets
 * the live changes and answers what loaded and what failed. Every `workspaces.reload_init` also loads the user's init
 * file again in the user host and drops the runtime changes of `settings.set` (`settings.ts`, DMN-1206).
 */

import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Mounted, ReloadedInit, ReloadedWorkspace, Unmounted } from "@omfp/protocol";
import { WorkspaceMethods, type WorkspaceReady } from "../contracts.ts";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { RpcFailure } from "../rpc.ts";
import { reloadUserInit } from "./settings.ts";
import { hubOf } from "./views/hub.ts";
import {
  checkManifest,
  type Mount,
  MountError,
  mount,
  type Place,
  sameManifest,
  unmount,
  update,
} from "./views/manifest.ts";

const PLACES: Record<string, Place> = { side_tab: "side_tab", main_tab: "main_tab", end: "end" };

/** A widget name or mount id: ASCII letters, digits, `_`, `-` and `.`, not first. */
export const WIDGET_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

export { migrations } from "./views/hub.ts";

export function install(k: KernelContext): void {
  const hub = hubOf(k);
  const mountsDir = join(k.paths.dataDir, "mounts");
  // The code of the last daemon's mounts stays while its live widget was restored (DMN-1350); the rest goes.
  pruneMounts(
    mountsDir,
    (workspaceId, id) => hub.liveWidget(workspaceId, id) === join(mountsDir, workspaceId, id, "index.tsx"),
  );
  const resetLive = (workspaceId: string): void => {
    rmSync(join(mountsDir, workspaceId), { recursive: true, force: true });
    hub.clearOverlay(workspaceId);
  };

  k.topics.define("views", async (id) => {
    if (id === undefined) throw new RpcFailure("bad_request", "unknown topic `views`: use views/<workspaceId>");
    // A reconnect can race the user host's local workspace declarations (DMN-1714).
    if (k.workspaces.get(id) === undefined) await k.user.ready();
    return hub.log(id);
  });

  k.methods.define("views.set", (raw) => {
    const params = new Params("views.set", raw);
    const workspaceId = params.string("workspaceId");
    k.workspaces.require(workspaceId);
    const manifest = params.raw("manifest");
    const error = checkManifest(manifest);
    if (error !== undefined) throw new RpcFailure("bad_request", error);
    if (params.has("expected") && !sameManifest(params.raw("expected") ?? null, hub.manifest(workspaceId))) {
      throw new RpcFailure("conflict", "the views changed since: they no longer are the expected manifest");
    }
    hub.setManifest(workspaceId, manifest);
    return {};
  });

  k.methods.define("views.mount", (raw): Mounted => {
    const params = new Params("views.mount", raw);
    const workspaceId = params.string("workspaceId");
    k.workspaces.require(workspaceId);
    const id = mountId(params.string("id"));
    const widget = params.optionalString("widget");
    const code = params.optionalString("code");
    if ((widget === undefined) === (code === undefined)) {
      throw new RpcFailure("bad_request", "give exactly one of `widget` and `code`");
    }
    const panel = params.optionalBoolean("panel") === true;
    const view = params.optionalString("view")?.trim();
    const placeName = params.optionalString("place");
    if (panel && (view !== undefined || placeName !== undefined)) {
      throw new RpcFailure("bad_request", "a panel floats over every view: `view` and `place` do not apply");
    }
    const place = placeName === undefined ? "default" : PLACES[placeName];
    if (place === undefined) throw params.invalid("`place` must be side_tab, main_tab or end");
    const props = params.optionalObject("props");
    const target: Mount["target"] = panel ? { panel: true } : { panel: false, view, place };
    const reference = widget === undefined ? `./widgets/${id}` : widgetReference(widget);
    const placed = edit(() =>
      mount(hub.manifest(workspaceId), {
        id,
        reference,
        props: (props === undefined ? {} : params.raw("props")) as Record<string, unknown>,
        target,
      }),
    );
    let codeReplaced = false;
    if (code !== undefined) codeReplaced = writeCode(k, mountsDir, workspaceId, id, code);
    hub.setManifest(workspaceId, placed.manifest);
    return {
      id,
      reference: placed.reference,
      panel: placed.view === undefined,
      view: placed.view ?? null,
      replaced: placed.replaced || codeReplaced,
    };
  });

  k.methods.define("views.mount_update", (raw): Mounted => {
    const params = new Params("views.mount_update", raw);
    const workspaceId = params.string("workspaceId");
    k.workspaces.require(workspaceId);
    const id = mountId(params.string("id"));
    const code = params.optionalString("code");
    params.optionalObject("props");
    const props = (params.raw("props") ?? {}) as Record<string, unknown>;
    const placed = edit(() => update(hub.manifest(workspaceId), id, props));
    if (code !== undefined) {
      if (placed.reference !== `./widgets/${id}` || hub.liveWidget(workspaceId, id) === undefined) {
        throw new RpcFailure(
          "bad_request",
          `mount ${id} shows ${placed.reference}, not code of its own: mount code with views.mount to replace it`,
        );
      }
      writeCode(k, mountsDir, workspaceId, id, code);
    }
    hub.setManifest(workspaceId, placed.manifest);
    return {
      id,
      reference: placed.reference,
      panel: placed.view === undefined,
      view: placed.view ?? null,
      replaced: true,
    };
  });

  k.methods.define("views.unmount", (raw): Unmounted => {
    const params = new Params("views.unmount", raw);
    const workspaceId = params.string("workspaceId");
    k.workspaces.require(workspaceId);
    const id = mountId(params.string("id"));
    const removed = edit(() => unmount(hub.manifest(workspaceId), id));
    hub.setManifest(workspaceId, removed.manifest);
    return { panel: removed.panel, views: removed.views, removedViews: removed.removedViews };
  });

  k.methods.define("views.reset", (raw) => {
    const params = new Params("views.reset", raw);
    const workspaceId = params.string("workspaceId");
    k.workspaces.require(workspaceId);
    resetLive(workspaceId);
    return {};
  });

  k.methods.define("workspaces.reload_init", async (raw): Promise<ReloadedInit> => {
    const params = new Params("workspaces.reload_init", raw ?? {});
    const workspaceId = params.optionalString("workspaceId");
    const targets = workspaceId === undefined ? k.workspaces.list() : [k.workspaces.require(workspaceId)];
    const user = reloadUserInit(k).then(
      (ready) => {
        for (const { file, message } of ready?.errors ?? []) k.log(`user host: ${file} failed to load: ${message}`);
      },
      (error: unknown) => k.log(`user host: ${error instanceof Error ? error.message : String(error)}`),
    );
    const workspaces = await Promise.all(
      targets.map(async (workspace): Promise<ReloadedWorkspace> => {
        // The files may be fixed: a host they left failed starts once for it (DMN-1719).
        workspace.host.retry();
        const ready = (await k.workspaces.call(workspace.id, WorkspaceMethods.reload, null)) as WorkspaceReady;
        resetLive(workspace.id);
        for (const { file, message } of ready.errors)
          k.log(`workspace ${workspace.name}: ${file} failed to load: ${message}`);
        return { workspaceId: workspace.id, loaded: ready.loaded, errors: ready.errors };
      }),
    );
    await user;
    return { workspaces };
  });
}

/** Deletes the folders `<mountsDir>/<workspaceId>/<id>` that `keep` does not keep, and workspace folders left empty. */
function pruneMounts(mountsDir: string, keep: (workspaceId: string, id: string) => boolean): void {
  for (const workspaceId of entries(mountsDir)) {
    const folder = join(mountsDir, workspaceId);
    for (const id of entries(folder)) {
      if (!keep(workspaceId, id)) rmSync(join(folder, id), { recursive: true, force: true });
    }
    if (entries(folder).length === 0) rmSync(folder, { recursive: true, force: true });
  }
}

/** The names in folder `dir`; none when it is missing or no folder. */
function entries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Runs a mount edit; its errors as the protocol's (DMN-1275). */
function edit<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof MountError) {
      throw new RpcFailure(error.code === "not_found" ? "not_found" : "bad_request", error.message);
    }
    throw error;
  }
}

function mountId(id: string): string {
  const trimmed = id.trim();
  if (!WIDGET_NAME.test(trimmed)) {
    throw new RpcFailure(
      "bad_request",
      `invalid mount id ${JSON.stringify(id)}: ASCII letters, digits, \`_\`, \`-\` and \`.\` (not first)`,
    );
  }
  return trimmed;
}

/** A widget reference as an agent wrote it: a bare name means `./widgets/<name>` (UI-902). */
function widgetReference(widget: string): string {
  const trimmed = widget.trim();
  if (trimmed === "") throw new RpcFailure("bad_request", "`widget` is empty");
  return trimmed.startsWith("./widgets/") || trimmed.startsWith("omfp:") ? trimmed : `./widgets/${trimmed}`;
}

/**
 * Writes a mount's code as the live widget `id` (`<dataDir>/mounts/<workspaceId>/<id>/index.tsx`, never in the
 * workspace); `true` when it replaced the mount's earlier code. A widget the workspace declares is never shadowed.
 */
function writeCode(k: KernelContext, mountsDir: string, workspaceId: string, id: string, code: string): boolean {
  const hub = hubOf(k);
  const declared = k.workspaces.require(workspaceId).registry.widgets.some((widget) => widget.name === id);
  if (declared) {
    throw new RpcFailure(
      "conflict",
      `cannot mount code as ${id}: the workspace declares a widget ${id}; choose another id, or edit that widget's file`,
    );
  }
  const folder = join(mountsDir, workspaceId, id);
  const file = join(folder, "index.tsx");
  const replaced = statSync(file, { throwIfNoEntry: false }) !== undefined;
  mkdirSync(folder, { recursive: true });
  writeFileSync(file, code);
  hub.setLiveWidget(workspaceId, id, file);
  return replaced;
}
