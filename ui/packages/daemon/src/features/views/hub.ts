/**
 * What the `views/<workspaceId>` topics (PRT-040) and the widget base (DMN-972) serve, built from each workspace's
 * registry (what its init files and evals declare) plus the workspace's live overlay:
 *
 * - `manifest`: the registry's views as a views manifest (`{ default?, views }`), in their declaration order (the
 *   registry's, DMN-1280: the manifest's key order is the windows' order, AGT-395); without any, the default manifest
 *   the Rust daemon wrote into new workspaces (AGT-010; never written now), unless a live manifest replaces
 *   it. UI and agent changes (`views.set`, `views.mount`, `views.mount_update`, `views.unmount`) only ever change the
 *   live manifest, never a file: decision 5 of #396, declarations are owned by code. The live manifest is dropped by
 *   `workspaces.reload_init`, `views.reset` and as soon as the registry's views change (a reload, an eval, a restarted
 *   host): code wins. To keep a change, declare it in `init.ts`.
 *   The live changes (manifest and widgets) are kept in the kernel's store too (`view_overlays`, DMN-1350), so a daemon
 *   restart brings them back: a restored overlay is shown at once, then checked when the workspace's host has started
 *   (its registry is then what the init files declare): its manifest stays only while the declared manifest it was made
 *   over is still the same JSON, else it goes as any live manifest does. Until then a registry change does not drop it
 *   (while the host loads, its registry is empty and the user's views stand in). The shell's slots
 *   (`ctx.shell.slot`) ride in it as `shell`: `{ <slot>: <widget reference> }`, a module path being the widget
 *   `shell.<slot>`.
 * - `declared`: while a live manifest replaces it, the registry's manifest (what the code declares), so windows tell
 *   declared nodes from live ones and mark the views with live changes (PRT-510); `null` without a live manifest.
 * - `widgets`: the registry's widgets (`ctx.widgets.define(name, path)`, a path anywhere), the slots' modules, plus
 *   the live ones (`widgets.copy`, `views.mount` with code, kept until `workspaces.reload_init` or `views.reset`, also
 *   across restarts), each with the version of its import graph (`graph.ts`); `entry` is the entry file's absolute
 *   path without its leading `/`.
 * - `keymap`: the registry's key bindings (`ctx.keys.bind`).
 * - `methods`: the names of the registry's methods (`ctx.methods.define`), what `workspace.call` reaches.
 * - `init`: the version of the workspace's window-side module (below); `null` when it has none.
 * - `stored`: what widgets stored with `useStored` (`widgets.state_set`, DMN-086), in the kernel's store.
 *
 * Window-side code (`ctx.window.load(path)`) reaches the window through the app's init loader: per scope (`user` for
 * what the user's init file declares, in the `index` topic's `init`; the workspace id for the rest, in `views/<id>`'s
 * `init`) the daemon serves `<widgetBase>/init/<scope>/<version>/init.ts`, an ordered list of window module URLs
 * (DMN-1477, DMN-1478). The app imports them independently so one broken graph does not block the rest. The list
 * itself may carry an init file diagnostic (DMN-975). The `user` scope lists the user host's declarations first
 * (DMN-1272), followed by otherwise unseen declarations from workspace hosts (e.g. a plugin waiting for `ctx.omfp`).
 * The user host's order is authoritative when those hosts' declarations differ.
 *
 * The widgets the user host declares (`ctx.widgets.define` in the user's init file, e.g. the flavor's `omfp:canvas`)
 * are the `index` topic's `widgets` (`source: "user"`, DMN-1290), served under the `user` scope like the workspaces'
 * are under theirs: windows resolve the user's views with them where no workspace declares the name (with no current
 * workspace, before its views arrive, while its host loads; UI-1120). A shell slot the user host fills with a module
 * path is the user widget `shell.<slot>` among them (DMN-1441), which `Settings.shell` names.
 *
 * Files are served at `<widgetBase>/<scope>/<name>/<version>/<absolute path>` (the scope's folders only: the workspace
 * folder, the user init file's folder and the folders of the declared modules), TypeScript and JSX compiled
 * (`compile.ts`), so relative imports resolve in the browser like on disk, anywhere in those folders. The topics and
 * the user scope's version follow the files: every folder holding a file of a module graph, or the nearest existing one
 * of a missing entry or of a file a missing relative import names, is watched, and a change publishes the new versions.
 * Only current, successfully served JavaScript from a widget's declared graph is marked for browser offline retention
 * (DMN-1600); having the widget capability alone does not opt a request into the offline cache.
 */

import { existsSync, type FSWatcher, watch } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ViewsEvent, ViewsState, WidgetInfo, WorkspaceBinding } from "@omfp/protocol";
import { type InitError, type Registry, WorkspaceNotices } from "../../contracts.ts";
import type { KernelContext } from "../../kernel/context.ts";
import type { EventLog } from "../../kernel/event-log.ts";
import type { Migrations } from "../../kernel/store.ts";
import type { WorkspaceRuntime } from "../../kernel/workspaces.ts";
import {
  type CompileError,
  type Exports,
  isCompiled,
  readExports,
  resolveRelative,
  standIn,
} from "../widgets/compile.ts";
import { ModuleFiles } from "../widgets/graph.ts";

import { defaultManifest, sameViewOrder } from "./manifest.ts";
/** The scope of what the user's init file declares for windows. */
export const USER_SCOPE = "user";
/** The URL name of window-side modules. */
const WINDOW_NAME = ".window";

/** A live change of one workspace, until `workspaces.reload_init` or `views.reset`; stored across restarts. */
interface Overlay {
  /** The live manifest, and the registry manifest it replaced (as JSON); `undefined` without one. */
  manifest: { value: unknown; base: string } | undefined;
  /** Live widgets, by name: their entry file. */
  widgets: Map<string, string>;
  /** Restored from the store and not yet checked against what the workspace declares once its host started. */
  restored: boolean;
}

/** A row of `view_overlays`. */
interface OverlayRow {
  workspace_id: string;
  manifest: string | null;
  base: string | null;
  widgets: string;
}

/** A served module: a widget or a window-side module. */
interface Entry {
  name: string;
  file: string;
}

/** What a scope's window-side module is made of. */
interface WindowScope {
  modules: string[];
  errors: InitError[];
  /** Folders whose files the scope serves. */
  roots: string[];
}

const VIEWS_CAPACITY = 64;

const STORE_MIGRATIONS = [
  `CREATE TABLE widget_state (
     workspace_id TEXT NOT NULL,
     instance TEXT NOT NULL,
     key TEXT NOT NULL,
     value TEXT NOT NULL,
     PRIMARY KEY (workspace_id, instance, key)
   )`,
  // The live changes of each workspace (DMN-1350): the live manifest (JSON, `NULL` without one) with the declared
  // manifest it was made over, and the live widgets (`{ <name>: <entry file> }`).
  `CREATE TABLE view_overlays (
     workspace_id TEXT PRIMARY KEY,
     manifest TEXT,
     base TEXT,
     widgets TEXT NOT NULL
   )`,
];

/** What the store runs for it (`Feature.migrations`). */
export const migrations: Migrations = { views: STORE_MIGRATIONS };

const HUBS = new WeakMap<KernelContext, ViewsHub>();

/** The kernel's hub, made at its first use (the `views` and `widgets` features share it). */
export function hubOf(k: KernelContext): ViewsHub {
  let hub = HUBS.get(k);
  if (hub === undefined) {
    hub = new ViewsHub(k);
    HUBS.set(k, hub);
  }
  return hub;
}

/** The views and widgets of every workspace. */
export class ViewsHub {
  readonly files: ModuleFiles;
  readonly #logs = new Map<string, EventLog<ViewsEvent, ViewsState>>();
  readonly #overlays = new Map<string, Overlay>();
  readonly #watchers = new Map<string, Map<string, FSWatcher>>();
  readonly #scheduled = new Set<string>();
  #exports: Exports | undefined | null = null;
  #stopped = false;

  constructor(private readonly k: KernelContext) {
    this.files = new ModuleFiles(() => this.exports());
    k.store.migrate("views", STORE_MIGRATIONS);
    this.#restore();
    k.workspaces.onNotice((workspace, name) => {
      if (name === WorkspaceNotices.registry) this.refresh(workspace.id);
    });
    // A restored overlay is checked once the host's registry is what the init files declare (DMN-1350).
    k.workspaces.onHostStarted((workspace) => this.#settle(workspace.id));
    for (const workspace of k.workspaces.list()) if (workspace.host.state === "running") this.#settle(workspace.id);
    // The user's views stand in for those of a workspace whose host has not loaded yet: they follow the user host.
    k.user.onChange(() => {
      for (const workspace of k.workspaces.list()) this.refresh(workspace.id);
      this.refreshUser();
    });
    // A removed workspace's widget state, live changes, topic and watchers go with it (DMN-086).
    k.workspaces.onRemoved((workspace) => {
      k.store.db.query("DELETE FROM widget_state WHERE workspace_id = ?").run(workspace.id);
      k.store.db.query("DELETE FROM view_overlays WHERE workspace_id = ?").run(workspace.id);
      this.#overlays.delete(workspace.id);
      this.#logs.delete(workspace.id);
      for (const watcher of this.#watchers.get(workspace.id)?.values() ?? []) watcher.close();
      this.#watchers.delete(workspace.id);
      this.refreshUser();
    });
    k.onStop(() => {
      this.#stopped = true;
      for (const watchers of this.#watchers.values()) for (const watcher of watchers.values()) watcher.close();
      this.#watchers.clear();
    });
  }

  /** The export names of the bundle's import-map modules (`<webDir>/widget-exports.json`), read once. */
  exports(): Exports | undefined {
    if (this.#exports === null) this.#exports = readExports(this.k.options.webDir);
    return this.#exports;
  }

  /** The log of `views/<workspaceId>`, made with the workspace's state now. */
  log(workspaceId: string): EventLog<ViewsEvent, ViewsState> {
    const existing = this.#logs.get(workspaceId);
    if (existing !== undefined) return existing;
    const workspace = this.k.workspaces.require(workspaceId);
    const state: ViewsState = { ...this.#compute(workspace), stored: this.#stored(workspaceId) };
    const log = this.k.topics.log<ViewsEvent, ViewsState>(`views/${workspaceId}`, state, applyViews, VIEWS_CAPACITY);
    this.#logs.set(workspaceId, log);
    this.#watch(workspace);
    return log;
  }

  /** The state of `views/<workspaceId>` now. */
  state(workspaceId: string): ViewsState {
    return this.log(workspaceId).state;
  }

  /** Reads the workspace's declarations and files again and publishes what changed (its topic, the user scope). */
  refresh(workspaceId: string): void {
    const workspace = this.k.workspaces.get(workspaceId);
    if (workspace === undefined || this.#stopped) return;
    const overlay = this.#overlays.get(workspaceId);
    if (
      overlay !== undefined &&
      !overlay.restored &&
      overlay.manifest !== undefined &&
      overlay.manifest.base !== JSON.stringify(registryManifest(workspace.registry, this.k.user.registry))
    ) {
      overlay.manifest = undefined;
      this.#save(workspaceId);
    }
    const log = this.#logs.get(workspaceId);
    if (log !== undefined) for (const event of changes(log.state, this.#compute(workspace))) log.push(event);
    this.#watch(workspace);
    this.refreshUser();
  }

  /**
   * Publishes the user scope's version and widgets when they changed (the `index` topic's `init` and `widgets`), and
   * watches their files.
   */
  refreshUser(): void {
    if (this.#stopped) return;
    const init = this.scopeVersion(USER_SCOPE);
    if ((this.k.index.state.init ?? null) !== init) this.k.index.push({ kind: "init_changed", init });
    const entries = this.userWidgets();
    const widgets = entries.map((entry) => this.#info(entry, "user"));
    if (!Bun.deepEquals(this.k.index.state.widgets ?? [], widgets)) {
      this.k.index.push({ kind: "widgets_changed", widgets });
    }
    this.#watchFiles(USER_SCOPE, [...this.windowScope(USER_SCOPE).modules, ...entries.map(({ file }) => file)]);
  }

  /**
   * The widgets the user host declares, by name (DMN-1290), and the shell slots it fills with a module path, each the
   * widget `shell.<slot>` (DMN-1441), as a workspace's are (DMN-986).
   */
  userWidgets(): Entry[] {
    const registry = this.k.user.registry;
    const byName = new Map(registry.widgets.map(({ name, path }) => [name, path]));
    for (const { name, ref } of registry.slots) if (isAbsolute(ref)) byName.set(`${SHELL_WIDGET}${name}`, ref);
    return [...byName].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, file]) => ({ name, file }));
  }

  /** The user's widget `name` with its version, as the `index` topic lists it (DMN-1290). */
  userWidgetInfo(name: string): WidgetInfo | undefined {
    const entry = this.userWidgets().find((widget) => widget.name === name);
    return entry === undefined ? undefined : this.#info(entry, "user");
  }

  /** The manifest windows show now: the live one, else the registry's (the default one without views). */
  manifest(workspaceId: string): unknown {
    const overlay = this.#overlays.get(workspaceId)?.manifest;
    return overlay !== undefined
      ? overlay.value
      : registryManifest(this.k.workspaces.require(workspaceId).registry, this.k.user.registry);
  }

  /** Replaces the live manifest of the workspace, until its next reload or change of its declared views. */
  setManifest(workspaceId: string, manifest: unknown): void {
    const workspace = this.k.workspaces.require(workspaceId);
    const overlay = this.#overlay(workspaceId);
    // An edit of a restored manifest not checked yet is made over the declared manifest that one was made over.
    const base =
      overlay.restored && overlay.manifest !== undefined
        ? overlay.manifest.base
        : JSON.stringify(registryManifest(workspace.registry, this.k.user.registry));
    overlay.manifest = { value: manifest, base };
    this.#save(workspaceId);
    this.refresh(workspaceId);
  }

  /** Adds or replaces the live widget `name`, until the workspace's next reload. */
  setLiveWidget(workspaceId: string, name: string, file: string): void {
    this.#overlay(workspaceId).widgets.set(name, file);
    this.#save(workspaceId);
    this.refresh(workspaceId);
  }

  /** The live widget `name`'s entry file, if any. */
  liveWidget(workspaceId: string, name: string): string | undefined {
    return this.#overlays.get(workspaceId)?.widgets.get(name);
  }

  /** Forgets the workspace's live changes, stored copy included (`workspaces.reload_init`, `views.reset`). */
  clearOverlay(workspaceId: string): void {
    this.#overlays.delete(workspaceId);
    this.#save(workspaceId);
    this.refresh(workspaceId);
  }

  /** The workspace's widgets: the registry's, then the live ones over them, by name. */
  widgets(workspace: WorkspaceRuntime): Entry[] {
    const byName = new Map(workspace.registry.widgets.map(({ name, path }) => [name, path]));
    // A shell slot filled by a module path is the widget `shell.<slot>` (DMN-986).
    for (const { name, ref } of workspace.registry.slots)
      if (isAbsolute(ref)) byName.set(`${SHELL_WIDGET}${name}`, ref);
    for (const [name, file] of this.#overlays.get(workspace.id)?.widgets ?? []) byName.set(name, file);
    return [...byName].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, file]) => ({ name, file }));
  }

  /** The widget `name` of the workspace with its version, as the topic lists it. */
  widgetInfo(workspace: WorkspaceRuntime, name: string): WidgetInfo | undefined {
    const entry = this.widgets(workspace).find((widget) => widget.name === name);
    return entry === undefined ? undefined : this.#info(entry);
  }

  /** Stores one key of a widget instance (`null` deletes it) and publishes `widget_stored` (DMN-086). */
  setStored(workspaceId: string, instance: string, key: string, value: unknown): void {
    if (value === null) {
      this.k.store.db
        .query("DELETE FROM widget_state WHERE workspace_id = ? AND instance = ? AND key = ?")
        .run(workspaceId, instance, key);
    } else {
      this.k.store.db
        .query(
          "INSERT INTO widget_state (workspace_id, instance, key, value) VALUES (?, ?, ?, ?) " +
            "ON CONFLICT (workspace_id, instance, key) DO UPDATE SET value = excluded.value",
        )
        .run(workspaceId, instance, key, JSON.stringify(value));
    }
    this.#logs.get(workspaceId)?.push({ kind: "widget_stored", instance, key, value });
  }

  /** The window-side modules of `scope` (`user` or a workspace id) and the load errors of its init files. */
  windowScope(scope: string): WindowScope {
    const userInit = this.k.paths.userInit;
    const userRoots = userInit === undefined ? [] : [dirname(userInit)];
    if (scope === USER_SCOPE) {
      const user = this.k.user.registry;
      const modules = new Set(user.windowModules.map(({ path }) => path));
      let errors = user.errors;
      for (const workspace of this.k.workspaces.list()) {
        for (const { path, origin } of workspace.registry.windowModules) if (origin === userInit) modules.add(path);
        const own = workspace.registry.errors.filter((error) => error.file === userInit);
        if (errors.length === 0) errors = own;
      }
      const ordered = [...modules];
      // A user widget's whole graph: a workspace widget with the same name, version and entry is served from here
      // too (UI-1121), however far outside the user's folders its relative imports reach.
      const widgets = this.userWidgets().flatMap(({ file }) => this.files.graph(file).map((dep) => dirname(dep)));
      return { modules: ordered, errors, roots: [...userRoots, ...ordered.map((file) => dirname(file)), ...widgets] };
    }
    const workspace = this.k.workspaces.get(scope);
    if (workspace === undefined) return { modules: [], errors: [], roots: [] };
    const { windowModules, errors } = workspace.registry;
    const modules = windowModules.filter(({ origin }) => origin !== userInit).map(({ path }) => path);
    return {
      modules,
      errors: errors.filter((error) => error.file !== userInit),
      roots: [
        workspace.path,
        ...userRoots,
        ...modules.map((file) => dirname(file)),
        ...this.widgets(workspace).map(({ file }) => dirname(file)),
      ],
    };
  }

  /** The version of the window-side module of `scope`; `null` when it has no module and no error. */
  scopeVersion(scope: string): string | null {
    const { modules, errors } = this.windowScope(scope);
    if (modules.length === 0 && errors.length === 0) return null;
    const files = modules.flatMap((file) => this.files.graph(file));
    return this.files.version(files, JSON.stringify({ modules, errors }));
  }

  /** Answers a request under the widget base; `rest` is the path after it. */
  async serve(rest: string): Promise<Response> {
    const segments = rest.split("/");
    const decoded = segments.map((segment) => safeDecode(segment));
    if (decoded.some((segment) => segment === undefined)) return notFound();
    const [first, second, third, ...path] = decoded as string[];
    if (first === "init" && second !== undefined && third !== undefined && path.join("/") === "init.ts") {
      return this.#serveInit(second);
    }
    if (first === undefined || second === undefined || third === undefined || path.length === 0) return notFound();
    return this.#serveFile(first, second, third, `/${path.join("/")}`);
  }

  #overlay(workspaceId: string): Overlay {
    let overlay = this.#overlays.get(workspaceId);
    if (overlay === undefined) {
      overlay = { manifest: undefined, widgets: new Map(), restored: false };
      this.#overlays.set(workspaceId, overlay);
    }
    return overlay;
  }

  /** Loads the stored overlays (DMN-1350), each still to be checked; live widgets whose entry is gone are left out. */
  #restore(): void {
    const rows = this.k.store.db
      .query<OverlayRow, []>("SELECT workspace_id, manifest, base, widgets FROM view_overlays")
      .all();
    for (const row of rows) {
      const widgets = new Map<string, string>();
      for (const [name, file] of Object.entries(parseObject(row.widgets))) {
        if (typeof file === "string" && existsSync(file)) widgets.set(name, file);
      }
      const manifest =
        row.manifest === null || row.base === null ? undefined : { value: JSON.parse(row.manifest), base: row.base };
      this.#overlays.set(row.workspace_id, { manifest, widgets, restored: true });
    }
  }

  /**
   * Checks a restored overlay once the workspace's host started: its manifest stays only while the declared manifest is
   * still the one it was made over (DMN-1350).
   */
  #settle(workspaceId: string): void {
    const overlay = this.#overlays.get(workspaceId);
    if (overlay === undefined || !overlay.restored) return;
    overlay.restored = false;
    this.refresh(workspaceId);
  }

  /** Writes the workspace's overlay to the store, or deletes it when it holds nothing. */
  #save(workspaceId: string): void {
    const overlay = this.#overlays.get(workspaceId);
    if (overlay === undefined || (overlay.manifest === undefined && overlay.widgets.size === 0)) {
      this.k.store.db.query("DELETE FROM view_overlays WHERE workspace_id = ?").run(workspaceId);
      return;
    }
    this.k.store.db
      .query(
        "INSERT INTO view_overlays (workspace_id, manifest, base, widgets) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT (workspace_id) DO UPDATE SET manifest = excluded.manifest, base = excluded.base, " +
          "widgets = excluded.widgets",
      )
      .run(
        workspaceId,
        overlay.manifest === undefined ? null : JSON.stringify(overlay.manifest.value),
        overlay.manifest?.base ?? null,
        JSON.stringify(Object.fromEntries(overlay.widgets)),
      );
  }

  #info({ name, file }: Entry, source: WidgetInfo["source"] = "workspace"): WidgetInfo {
    const files = this.files.graph(file);
    return { name, source, version: this.files.version(files), entry: file.slice(1) };
  }

  #compute(workspace: WorkspaceRuntime): Omit<ViewsState, "stored"> {
    const keymap: WorkspaceBinding[] = workspace.registry.keys.map(({ origin, ...binding }) =>
      origin === this.k.paths.userInit ? { ...binding, fromUser: true } : binding,
    );
    const live = this.#overlays.get(workspace.id)?.manifest;
    return {
      manifest: this.manifest(workspace.id),
      declared: live === undefined ? null : registryManifest(workspace.registry, this.k.user.registry),
      widgets: this.widgets(workspace).map((entry) => this.#info(entry)),
      keymap,
      init: this.scopeVersion(workspace.id),
      methods: workspace.registry.methods.map(({ name }) => name),
    };
  }

  #stored(workspaceId: string): Record<string, Record<string, unknown>> {
    const rows = this.k.store.db
      .query<{ instance: string; key: string; value: string }, [string]>(
        "SELECT instance, key, value FROM widget_state WHERE workspace_id = ? ORDER BY instance, key",
      )
      .all(workspaceId);
    const stored: Record<string, Record<string, unknown>> = {};
    for (const { instance, key, value } of rows) {
      stored[instance] = { ...stored[instance], [key]: JSON.parse(value) as unknown };
    }
    return stored;
  }

  /**
   * Watches the folders of every file the workspace's modules load, and of every missing entry or file their
   * unresolved relative imports may name (its nearest existing folder), so creating it refreshes them.
   */
  #watch(workspace: WorkspaceRuntime): void {
    this.#watchFiles(workspace.id, [
      ...this.widgets(workspace).map(({ file }) => file),
      ...this.windowScope(workspace.id).modules,
    ]);
  }

  /** Watches what the modules `entries` of `scope` (a workspace id or `user`) load; a change refreshes the scope. */
  #watchFiles(scope: string, entries: readonly string[]): void {
    const files = entries.flatMap((entry) => this.files.graph(entry));
    const dirs = new Set(files.map((file) => dirname(file)));
    const loaded = new Set(files);
    const absent = entries.filter((entry) => !loaded.has(entry));
    for (const missing of [...absent, ...this.files.missing(files)]) {
      let dir = dirname(missing);
      while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
      dirs.add(dir);
    }
    const watchers = this.#watchers.get(scope) ?? new Map<string, FSWatcher>();
    this.#watchers.set(scope, watchers);
    for (const [dir, watcher] of watchers) {
      if (dirs.has(dir)) continue;
      watcher.close();
      watchers.delete(dir);
    }
    for (const dir of dirs) {
      if (watchers.has(dir)) continue;
      try {
        watchers.set(
          dir,
          watch(dir, () => this.#schedule(scope)),
        );
      } catch {
        // A folder that went: the next refresh forgets it.
      }
    }
  }

  /** Refreshes `scope` once the current burst of file events is over (one macrotask later). */
  #schedule(scope: string): void {
    if (this.#scheduled.has(scope)) return;
    this.#scheduled.add(scope);
    setTimeout(() => {
      this.#scheduled.delete(scope);
      if (scope === USER_SCOPE) this.refreshUser();
      else this.refresh(scope);
    }, 0);
  }

  #serveInit(scope: string): Response {
    const { modules, errors } = this.windowScope(scope);
    const version = this.scopeVersion(scope);
    if (version === null) return notFound();
    const base = this.k.http.widgetBase;
    const display = this.#display(scope);
    const entries = modules.map((file) => ({
      file: display(file),
      url: fileUrl(base, scope, WINDOW_NAME, version, file),
    }));
    const lines = [`export const windowModules = ${JSON.stringify(entries)};`];
    if (errors[0] !== undefined) {
      lines.push(`export const compileError = ${JSON.stringify(initCompileError(errors[0], display))};`);
    }
    return javascript(lines.join("\n"));
  }

  async #serveFile(scope: string, name: string, version: string, requested: string): Promise<Response> {
    const path = resolve("/", requested);
    const { roots, modules } = this.windowScope(scope);
    if (!roots.some((root) => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`))) {
      return notFound();
    }
    const file = resolveRelative(path, `./${path.split(sep).at(-1) ?? ""}`);
    if (file === undefined) return notFound();
    const eligible = name !== WINDOW_NAME && (isCompiled(file) || /\.m?js$/.test(file));
    if (!isCompiled(file) && !eligible)
      return new Response(Bun.file(file), { headers: { "cache-control": "no-cache" } });
    const display = this.#display(scope);
    const workspace = this.k.workspaces.get(scope);
    const widgets = scope === USER_SCOPE ? this.userWidgets() : workspace === undefined ? [] : this.widgets(workspace);
    const entries =
      name === WINDOW_NAME ? modules : widgets.filter((widget) => widget.name === name).map((widget) => widget.file);
    const offline =
      eligible &&
      entries.some((entry) => {
        const graph = this.files.graph(entry);
        return graph.includes(file) && this.files.version(graph) === version;
      });
    if (!isCompiled(file)) {
      return offline
        ? javascript(Bun.file(file), true)
        : new Response(Bun.file(file), { headers: { "cache-control": "no-cache" } });
    }
    // An entry stands for its whole graph: the first file that does not compile replaces it (DMN-973).
    const error = entries.includes(file) ? await this.files.firstError(this.files.graph(file), display) : undefined;
    if (error !== undefined) return javascript(standIn(error));
    const compiled = await this.files.compile(file, display(file));
    return compiled.ok ? javascript(compiled.module, offline) : javascript(standIn(compiled.error));
  }

  /** How errors of `scope` name a file: relative to the workspace folder when inside it, else absolute. */
  #display(scope: string): (file: string) => string {
    const folder = this.k.workspaces.get(scope)?.path;
    return (file) => {
      if (folder === undefined) return file;
      const inside = relative(folder, file);
      return inside.startsWith("..") || isAbsolute(inside) ? file : inside;
    };
  }
}

/**
 * The registry's views as a manifest, in the registry's order (DMN-1280); `default` when a view has that id. Without views, the user host's (`user`):
 * while a workspace's host loads, its registry is empty, and the user's init file's views (a flavor's default view)
 * stand in for what it will declare, so a window does not show the core's view then swap its layout (remounting the
 * chat under the user's typing). Without either, the default manifest.
 */
export function registryManifest(registry: Registry, user: Registry): unknown {
  const source = registry.views.length === 0 ? user : registry;
  const declared = Object.fromEntries(source.views.map(({ id, title, layout }) => [id, { title, layout }]));
  const views =
    source.views.length === 0
      ? defaultManifest()
      : { ...("default" in declared ? { default: "default" } : {}), views: declared };
  if (registry.slots.length === 0) return views;
  // The shell's slots: a widget reference each, a module path as its widget `shell.<slot>` (DMN-986).
  const shell = Object.fromEntries(registry.slots.map(({ name, ref }) => [name, slotReference(name, ref)]));
  return { ...views, shell };
}

/** The name prefix of the widgets made of shell slots' module paths. */
const SHELL_WIDGET = "shell.";

/**
 * The widget reference filling slot `name` with `ref` (DMN-986, DMN-1441): a widget reference as declared, a module path
 * (absolute) as the widget `shell.<slot>` (a workspace's, or the user's under the `user` scope).
 */
export function slotReference(name: string, ref: string): string {
  return isAbsolute(ref) ? `./widgets/${SHELL_WIDGET}${name}` : ref;
}

/** The URL of a module file: `<base>/<scope>/<name>/<version>/<absolute path, segment by segment>`. */
function fileUrl(base: string, scope: string, name: string, version: string, file: string): string {
  const path = file
    .split(sep)
    .filter((part) => part !== "")
    .map(encodeURIComponent)
    .join("/");
  return `${base}/${encodeURIComponent(scope)}/${encodeURIComponent(name)}/${version}/${path}`;
}

/** An init file's load error as the compile error the window shows: its position when the message starts with one. */
function initCompileError({ file, message }: InitError, display: (file: string) => string): CompileError {
  const match = /^(.*?):(\d+):(\d+): ([\s\S]*)$/.exec(message);
  if (match !== null && match[1] === file) {
    return { file: display(file), line: Number(match[2]), column: Number(match[3]), message: match[4] ?? "" };
  }
  return {
    file: display(file),
    line: null,
    column: null,
    message: message.startsWith(`${file}: `) ? message.slice(file.length + 2) : message,
  };
}

/** The JSON object `text` holds; empty when it holds anything else. */
function parseObject(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function safeDecode(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function javascript(body: string | Blob, offline = false): Response {
  const headers = new Headers({ "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" });
  if (offline) headers.set("x-omfp-offline-module", "1");
  return new Response(body, { headers });
}

function notFound(): Response {
  return new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
}

/** Folds a `views/<id>` event into its state (PRT-040). */
export function applyViews(state: ViewsState, event: ViewsEvent): ViewsState {
  switch (event.kind) {
    case "views_manifest":
      return { ...state, manifest: event.manifest ?? null, declared: event.declared ?? null };
    case "views_widgets":
      return { ...state, widgets: event.widgets };
    case "views_methods":
      return { ...state, methods: event.methods };
    case "views_keymap":
      return { ...state, keymap: event.keymap };
    case "views_init":
      return { ...state, init: event.init ?? null };
    case "widget_stored": {
      const keys = { ...state.stored[event.instance] };
      if (event.value === null) delete keys[event.key];
      else keys[event.key] = event.value;
      const stored = { ...state.stored, [event.instance]: keys };
      if (Object.keys(keys).length === 0) delete stored[event.instance];
      return { ...state, stored };
    }
  }
}

/** The events turning `state` into `fresh` (without the stored values). */
function changes(state: ViewsState, fresh: Omit<ViewsState, "stored">): ViewsEvent[] {
  const events: ViewsEvent[] = [];
  if (
    !Bun.deepEquals(state.manifest ?? null, fresh.manifest ?? null) ||
    !Bun.deepEquals(state.declared ?? null, fresh.declared ?? null) ||
    // A new order of the same views is a change too (AGT-395): `deepEquals` ignores key order.
    !sameViewOrder(state.manifest ?? null, fresh.manifest ?? null)
  ) {
    events.push({ kind: "views_manifest", manifest: fresh.manifest ?? null, declared: fresh.declared ?? null });
  }
  if (!Bun.deepEquals(state.keymap ?? [], fresh.keymap ?? [])) {
    events.push({ kind: "views_keymap", keymap: fresh.keymap ?? [] });
  }
  if ((state.init ?? null) !== (fresh.init ?? null)) events.push({ kind: "views_init", init: fresh.init ?? null });
  if (!Bun.deepEquals(state.widgets, fresh.widgets)) events.push({ kind: "views_widgets", widgets: fresh.widgets });
  if (!Bun.deepEquals(state.methods ?? [], fresh.methods ?? [])) {
    events.push({ kind: "views_methods", methods: fresh.methods ?? [] });
  }
  return events;
}
