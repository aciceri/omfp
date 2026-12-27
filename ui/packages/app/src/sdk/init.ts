/**
 * Init files (UI-260..UI-263, UI-267): the user's `init.ts` (next to `theme.css`,
 * served by the daemon) and the current workspace's `.omfp/init.ts` list ES modules compiled like widgets. Each
 * module's default export is called with an {@link InitApi} in declaration order (user scope before workspace).
 * Registrations and cleanups belong to their scope's run but are also tracked by module: a failed setup removes
 * that module's effects only (UI-1268). Before a scope reruns or goes away, its cleanups still run newest first.
 */

import type { JobView, RunInfo, ThreadSummary } from "@omfp/protocol";
import {
  type InitBindings,
  type KeymapOverride,
  type Mode,
  NO_INIT_BINDINGS,
  normalizeKeys,
} from "../keymap/keymap.ts";
import { strings } from "../strings/index.ts";
import { type LayoutNode, parseLayout } from "../view/layout.ts";
import type { ResolvedPanel, Views } from "../view/views.ts";
import type { JobEventKind } from "../vm/jobs.ts";
import { errorMessage } from "./actions.ts";
import { type Command, scopesAt } from "./commands.ts";
import type { ComposerPart } from "./composer-parts.ts";
import type { ContextMenu } from "./context-menu.ts";
import type { FileViewer } from "./file-viewers.ts";
import type { OmfpHost, SdkClient } from "./host.tsx";
import { type InitFile, InitViews } from "./init-views.ts";
import { type JobActions, jobActions } from "./jobs.ts";
import { callUser, callWorkspace } from "./methods.ts";
import { classifyModule, type Importer, retryModuleUrl, type WidgetLoadError } from "./modules.ts";
import { type NotifyRequest, sendNotify } from "./notify.ts";

const text = strings.init;

export type { InitFile } from "./init-views.ts";

/** The thread changes an init file can listen to (the same as the window's notices, UI-192). */
export type ThreadEventKind = "attention" | "failed" | "finished";

/** Every event an init file can listen to: thread changes, and runs of the declared jobs (UI-748). */
export type InitEventKind = ThreadEventKind | JobEventKind;

/** A key binding an init file makes; `mode` defaults to `normal`. */
export interface InitBinding {
  readonly mode?: Mode;
  readonly keys: string;
  /** A command id; `""` removes the binding of `keys` in `mode`. */
  readonly command: string;
  readonly args?: readonly string[];
}

/** A command an init file registers: a {@link Command} without `init`, which the API sets, nor `widget`. */
export type InitCommand = Omit<Command, "init" | "widget">;

/** A top-level folder of the workspace, as `omfp.workspace.folders` lists it. */
export interface InitFolder {
  /** Its entry name in the workspace folder. */
  readonly name: string;
  /** Its absolute path inside the workspace (the symlink's path for a link). */
  readonly path: string;
}

/** What the init files read from the window: the current workspace, its `views.json` and its folders. */
export interface InitContext {
  readonly workspaceId: string | undefined;
  /** `views.json` as on the `views/<id>` topic; `undefined` before it arrives. */
  readonly manifest: unknown;
  readonly folders: readonly InitFolder[];
}

const NO_CONTEXT: InitContext = { workspaceId: undefined, manifest: undefined, folders: [] };

/** `omfp.views` (UI-267). */
export interface ViewsApi {
  /** The views of the workspace's `.omfp/views.json` (only that file loads), as the window shows them. */
  load(file: "views.json"): InitViews;
  /** Shows `views` as they are now in this window instead of `views.json`'s; the last file's call wins. */
  use(views: InitViews): () => void;
  /**
   * Changes whatever views the window ends up with (after every `use`): `transform` changes the views it gets, or
   * returns other views; returns its removal.
   */
  transform(transform: (views: InitViews) => InitViews | undefined): () => void;
}

/** `omfp.workspace`: the window's current workspace. */
export interface InitWorkspace {
  readonly id: string | undefined;
  /** Its top-level folders; reading them runs the file again when they change. */
  readonly folders: readonly InitFolder[];
}

/** `omfp.jobs` (UI-748): the current workspace's declared jobs, and the actions on them by name. */
export interface InitJobs extends JobActions {
  /** The jobs of its `jobs/<id>` as the window holds it at the call; `[]` before it arrived. */
  list(): readonly JobView[];
  /** The job named `name` of {@link InitJobs.list}. */
  get(name: string): JobView | undefined;
  /** Why its job declarations are refused; `null` when valid, absent or not known yet. */
  readonly error: string | null;
}

/** What an init file's default export receives. */
export interface InitApi {
  /** Which file this is. */
  readonly file: InitFile;
  /** The workspace whose `.omfp/init.ts` this is; `undefined` for the user's file. */
  readonly workspaceId: string | undefined;
  /** The window's host (registry, window store, notices, protocol client): everything else the SDK does. */
  readonly host: OmfpHost;
  /** Every protocol method, typed: `call("thread.prompt", { threadId, text })`. */
  readonly call: SdkClient["call"];
  /**
   * Calls `method`, a method the workspace's `init.ts` or an eval defines (`workspace.call`, PRT-331): of this file's
   * workspace, else (the user's file) the window's current one.
   */
  callWorkspace<R = unknown>(method: string, params?: unknown): Promise<R>;
  /**
   * Calls `method`, a daemon-wide method the user's `init.ts` defines in the user host (`user.call`, PRT-456); the
   * plugin learns this window as the caller.
   */
  callUser<R = unknown>(method: string, params?: unknown): Promise<R>;
  /**
   * Adds a part to the chat composer (a panel, buttons, whether it holds the composer; the flavor's live voice is
   * one); returns its removal.
   */
  composer(part: ComposerPart): () => void;
  /**
   * Contributes a read-only text preview for the given extensions (UI-1266). Workspace previews take priority;
   * within each scope the last registration wins. Returns its removal and removes it when this init run ends.
   */
  fileViewer(viewer: FileViewer): () => void;
  /** Registers a command for the keymap and the `:` line; returns its removal. */
  command(command: InitCommand): () => void;
  /** Binds keys over the defaults, the daemon's settings and the workspace's `ctx.keys.bind`; returns the removal of these bindings. */
  bind(bindings: InitBinding | readonly InitBinding[]): () => void;
  /**
   * Adds items to the context menus on `on` (`message`, `file`, `thread`): registered commands by id or alias, or
   * `{ command, title }`, each run with the clicked target as its argument (UI-319); returns their removal.
   */
  contextMenu(menu: ContextMenu): () => void;
  /**
   * Notifies the user through the daemon like `useNotify()` (UI-1018): the focused omfp window shows it, the user's
   * phones get it while no window has the focus (always with `urgency: "high"`); this window shows it when it cannot
   * reach the daemon.
   */
  notify(request: NotifyRequest): void;
  /** Calls `listener` whenever a thread starts needing the user, fails, or finishes a turn; returns its removal. */
  on(event: ThreadEventKind, listener: (thread: ThreadSummary) => void): () => void;
  /**
   * Calls `listener` once per run of a declared job of any workspace whose jobs the index counts, as this window hears
   * of it: when it starts, when it ends, and when it ends `failed` (UI-748); returns its removal.
   */
  on(event: JobEventKind, listener: (run: RunInfo) => void): () => void;
  /** The views of this window (UI-267): `load`, `use`, `transform`. */
  readonly views: ViewsApi;
  /** The current workspace and its folders. */
  readonly workspace: InitWorkspace;
  /** The current workspace's declared jobs (UI-748). */
  readonly jobs: InitJobs;
  /** Floats `node` (a layout node; its `title` prop labels it) over every view of this window. */
  panel(id: string, node: unknown): () => void;
  /** Runs a command by id or alias in the scopes around the focused element; `false` when nothing answers. */
  run(name: string, args?: readonly string[]): boolean;
  /** Calls `cleanup` before the file runs again or goes away. */
  onCleanup(cleanup: () => void): void;
}

/** Why an init file failed. */
export interface InitError {
  readonly file: InitFile;
  readonly module?: string;
  readonly message: string;
}

/** What the init files currently add to the window. */
export interface InitSnapshot {
  readonly bindings: InitBindings;
  /**
   * The views of the window when an init file uses views or transforms them (UI-267), for the context's manifest;
   * `undefined`: `views.json`'s as they are.
   */
  readonly views: { readonly manifest: unknown; readonly views: Views } | undefined;
  readonly panels: readonly ResolvedPanel[];
  readonly errors: readonly InitError[];
}

const EMPTY: InitSnapshot = { bindings: NO_INIT_BINDINGS, views: undefined, panels: [], errors: [] };

/** A run's read of something it has not read. */
const UNREAD: unique symbol = Symbol("unread");

interface Transform {
  readonly transform: (views: InitViews) => InitViews | undefined;
}

interface Listener {
  readonly event: InitEventKind;
  readonly listener: (value: ThreadSummary | RunInfo) => void;
  readonly module: ModuleRun;
}

/** One run of an init file, from its import until it is replaced. */
interface Run {
  readonly file: InitFile;
  readonly url: string | undefined;
  readonly workspaceId: string | undefined;
  /** `false` once replaced: what it still registers is removed at once. */
  live: boolean;
  readonly modules: ModuleRun[];
  /** Removals and cleanups across modules, called newest first. */
  readonly disposers: Set<{ module: ModuleRun; dispose: () => void }>;
  bindings: readonly KeymapOverride[];
  readonly used: { views: InitViews; module: ModuleRun }[];
  /** Its `views.transform`s, in registration order. */
  transforms: readonly Transform[];
  readonly panels: Map<string, ResolvedPanel[]>;
  readonly listeners: Set<Listener>;
}

interface ModuleRun {
  readonly run: Run;
  readonly name: string | undefined;
  live: boolean;
  error?: string;
  /** The manifest its `views.load` read, and the folders it read (as JSON): a change reruns the scope. */
  readManifest: unknown;
  readFolders: string | typeof UNREAD;
}

/** One independently importable entry of the daemon's scope module (DMN-1477). */
interface WindowEntry {
  readonly file: string;
  readonly url: string;
}

function isWindowEntry(value: unknown): value is WindowEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    "file" in value &&
    typeof value.file === "string" &&
    "url" in value &&
    typeof value.url === "string"
  );
}

function loadError({ file, line, column, message }: WidgetLoadError): string {
  const at = line === null ? "" : `:${line}${column === null ? "" : `:${column}`}`;
  return file === undefined ? message : `${file}${at}: ${message}`;
}

function newRun(file: InitFile, url: string | undefined, workspaceId: string | undefined): Run {
  return {
    file,
    url,
    workspaceId,
    live: true,
    modules: [],
    disposers: new Set(),
    bindings: [],
    used: [],
    transforms: [],
    panels: new Map(),
    listeners: new Set(),
  };
}

const FILES: readonly InitFile[] = ["user", "workspace"];

/** The window's init files: their runs and what they add (the frame reads {@link InitFiles.getSnapshot}). */
export class InitFiles {
  readonly #host: () => OmfpHost;
  readonly #importer: Importer;
  readonly #runs: Record<InitFile, Run> = {
    user: newRun("user", undefined, undefined),
    workspace: newRun("workspace", undefined, undefined),
  };
  readonly #errors: Record<InitFile, string | undefined> = { user: undefined, workspace: undefined };
  /** The latest failure of each file's transforms, computed with the views. */
  #transformErrors: Record<InitFile, string | undefined> = { user: undefined, workspace: undefined };
  readonly #attempts = new Map<string, number>();
  #context: InitContext = NO_CONTEXT;
  #queue: Promise<void> = Promise.resolve();
  #snapshot: InitSnapshot = EMPTY;
  readonly #listeners = new Set<() => void>();

  /** `host` is read lazily: the host holds this object. */
  constructor(host: () => OmfpHost, importer: Importer) {
    this.#host = host;
    this.#importer = importer;
  }

  readonly getSnapshot = (): InitSnapshot => this.#snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /**
   * Makes `url` (`undefined`: none) the module of `file`, for `workspaceId` (the workspace's file): unless it already
   * is, the current run is cleaned up and the new module imported and run. Loads run one at a time, in call order.
   */
  load(
    file: InitFile,
    url: string | undefined,
    workspaceId?: string,
    options?: { readonly suppressImportError?: () => boolean | Promise<boolean> },
  ): Promise<void> {
    return this.#enqueue(() => this.#load(file, url, workspaceId, false, options?.suppressImportError));
  }

  /**
   * What the files read (UI-267): the current workspace, its `views.json` and folders. A file whose run read the
   * manifest or the folders runs again when they change.
   */
  setContext(context: InitContext): void {
    this.#context = context;
    for (const file of FILES) {
      if (this.#stale(this.#runs[file])) {
        // Checked again once the loads before it ran: one of them may have run the file on this context already.
        void this.#enqueue(async () => {
          const run = this.#runs[file];
          if (this.#stale(run)) {
            await this.#load(file, run.url, run.workspaceId, true);
          }
        });
      }
    }
    this.#changed();
  }

  /** Whether `run` read a manifest or folders the context no longer has. */
  #stale(run: Run): boolean {
    const { manifest, folders } = this.#context;
    return run.modules.some(
      ({ readManifest, readFolders }) =>
        (readManifest !== UNREAD && readManifest !== manifest) ||
        (readFolders !== UNREAD && readFolders !== JSON.stringify(folders)),
    );
  }

  #enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.#queue.then(work);
    this.#queue = next;
    return next;
  }

  /** Resolves once the loads asked for so far have run (tests wait on it). */
  settled(): Promise<void> {
    return this.#queue;
  }

  /** Every listener of `event`, the user's file's first (the frame calls it for each thread change). */
  emit(event: ThreadEventKind, thread: ThreadSummary): void;
  /** The same for a run of a declared job (the frame calls it for each run event, UI-748). */
  emit(event: JobEventKind, run: RunInfo): void;
  emit(event: InitEventKind, value: ThreadSummary | RunInfo): void {
    for (const file of FILES) {
      const run = this.#runs[file];
      for (const entry of [...run.listeners]) {
        if (entry.event === event) {
          this.#guard(
            entry.module,
            (message) => text.listener(event, message),
            () => entry.listener(value),
          );
        }
      }
    }
  }

  /** Closes a floating panel an init file added, in this window until the file runs again. */
  closePanel(id: string): void {
    for (const file of FILES) {
      if (this.#runs[file].panels.delete(id)) {
        this.#changed();
      }
    }
  }

  async #load(
    file: InitFile,
    url: string | undefined,
    workspaceId: string | undefined,
    again: boolean,
    suppressImportError?: () => boolean | Promise<boolean>,
  ): Promise<void> {
    const current = this.#runs[file];
    if (current.url === url && current.workspaceId === workspaceId && !again) {
      return;
    }
    this.#errors[file] = undefined;
    current.live = false;
    this.#dispose(current);
    const run = newRun(file, url, workspaceId);
    this.#runs[file] = run;
    this.#changed();
    if (url === undefined) {
      return;
    }
    let scope: unknown;
    const scopeAttempt = this.#attempts.get(url) ?? 0;
    try {
      scope = await this.#importer(retryModuleUrl(url, scopeAttempt));
    } catch (error) {
      this.#attempts.set(url, scopeAttempt + 1);
      if (suppressImportError !== undefined && (await suppressImportError())) {
        run.live = false;
        this.#runs[file] = newRun(file, undefined, workspaceId);
        this.#changed();
        return;
      }
      this.#errors[file] = text.load(errorMessage(error));
      this.#changed();
      return;
    }
    const entries =
      typeof scope === "object" && scope !== null && "windowModules" in scope ? scope.windowModules : undefined;
    if (!Array.isArray(entries) || !entries.every(isWindowEntry)) {
      // A single module (or a scope from before the entry list was introduced).
      this.#execute(this.#module(run, undefined), scope);
      return;
    }
    if (typeof scope === "object" && scope !== null && "compileError" in scope) {
      const loaded = classifyModule(scope, text.noDefaultExport);
      if (loaded.kind === "error") this.#errors[file] = loadError(loaded.error);
      this.#changed();
    }
    for (const { file: name, url: entry } of entries) {
      const module = this.#module(run, name);
      let imported: unknown;
      const entryAttempt = this.#attempts.get(entry) ?? 0;
      try {
        imported = await this.#importer(retryModuleUrl(entry, entryAttempt));
      } catch (error) {
        this.#attempts.set(entry, entryAttempt + 1);
        if (suppressImportError !== undefined && (await suppressImportError())) {
          run.live = false;
          this.#dispose(run);
          this.#runs[file] = newRun(file, undefined, workspaceId);
          this.#changed();
          return;
        }
        this.#fail(module, text.load(errorMessage(error)));
        continue;
      }
      this.#execute(module, imported);
    }
  }

  #module(run: Run, name: string | undefined): ModuleRun {
    const module: ModuleRun = { run, name, live: true, readManifest: UNREAD, readFolders: UNREAD };
    run.modules.push(module);
    return module;
  }

  #execute(module: ModuleRun, imported: unknown): void {
    const loaded = classifyModule(imported, text.noDefaultExport);
    if (loaded.kind === "error") {
      const { file } = loaded.error;
      this.#fail(module, loadError(loaded.error), { alreadyNamed: file === module.name });
      return;
    }
    const main = loaded.component as unknown as (api: InitApi) => unknown;
    this.#guard(
      module,
      (message) => message,
      () => main(this.#api(module)),
      {
        rollback: true,
        done: (cleanup) => {
          if (typeof cleanup === "function") this.#own(module, cleanup as () => void);
        },
      },
    );
  }

  /** Reports a throw or rejected promise; only failed setup (not a command or listener) rolls back the module. */
  #guard(
    module: ModuleRun,
    describe: (message: string) => string,
    work: () => unknown,
    { rollback = false, done }: { rollback?: boolean; done?: (value: unknown) => void } = {},
  ): void {
    const fail = (error: unknown) => this.#fail(module, describe(errorMessage(error)), { rollback });
    try {
      const result = work();
      if (result instanceof Promise) {
        result.then((value: unknown) => done?.(value), fail);
      } else {
        done?.(result);
      }
    } catch (error) {
      fail(error);
    }
  }

  /** Runs the removal once, immediately if its owner has already gone away. */
  #own(module: ModuleRun, dispose: () => void): () => void {
    const { run } = module;
    if (!run.live || !module.live) {
      this.#guard(module, text.cleanup, dispose);
      return () => {};
    }
    const owned = {
      module,
      dispose: () => {
        if (run.disposers.delete(owned)) dispose();
      },
    };
    run.disposers.add(owned);
    return owned.dispose;
  }

  #dispose(run: Run, module?: ModuleRun): void {
    for (const owned of [...run.disposers].reverse()) {
      if (module !== undefined && owned.module !== module) continue;
      try {
        owned.dispose();
      } catch (error) {
        const message = text.cleanup(errorMessage(error));
        this.#errors[run.file] = owned.module.name === undefined ? message : `${owned.module.name}: ${message}`;
      }
    }
  }

  #fail(
    module: ModuleRun,
    message: string,
    { rollback = false, alreadyNamed = false }: { rollback?: boolean; alreadyNamed?: boolean } = {},
  ): void {
    const { run, name } = module;
    if (!run.live || !module.live) return;
    module.error = name === undefined || alreadyNamed ? message : `${name}: ${message}`;
    if (rollback) {
      module.live = false;
      this.#dispose(run, module);
    }
    this.#changed();
  }

  #api(module: ModuleRun): InitApi {
    const { run } = module;
    const host = this.#host();
    const changedIn = (change: () => void) => () => {
      change();
      this.#changed();
    };
    const context = () => this.#context;
    const jobsState = () => {
      const { workspaceId } = this.#context;
      return workspaceId === undefined ? undefined : host.client.model.workspaceJobs.get(workspaceId)?.state;
    };
    return {
      file: run.file,
      workspaceId: run.workspaceId,
      host,
      call: host.client.call.bind(host.client),
      callWorkspace: <R>(method: string, params?: unknown) =>
        callWorkspace<R>(host, run.workspaceId ?? this.#context.workspaceId, method, params),
      callUser: <R>(method: string, params?: unknown) => callUser<R>(host, method, params),
      composer: (part) => this.#own(module, host.composer.add(part)),
      fileViewer: (viewer) => this.#own(module, host.fileViewers.add(viewer, run.workspaceId)),
      command: (command) =>
        this.#own(
          module,
          host.commands.register({
            ...command,
            init: run.file,
            run: (args, element) =>
              this.#guard(
                module,
                (message) => text.command(command.id, message),
                () => command.run(args, element),
              ),
          }),
        ),
      bind: (bindings) => {
        const entries: KeymapOverride[] = (Array.isArray(bindings) ? bindings : [bindings]).map(
          (binding: InitBinding) => ({
            mode: binding.mode ?? "normal",
            keys: normalizeKeys(binding.keys),
            command: binding.command,
            ...(binding.args === undefined ? {} : { args: binding.args }),
          }),
        );
        run.bindings = [...run.bindings, ...entries];
        this.#changed();
        return this.#own(
          module,
          changedIn(() => {
            run.bindings = run.bindings.filter((binding) => !entries.includes(binding));
          }),
        );
      },
      contextMenu: (menu) => this.#own(module, host.contextMenus.register(menu, run.file)),
      notify: (request) => sendNotify(host, request),
      on: (event: InitEventKind, listener: (value: never) => void) => {
        // Each kind's listener gets that kind's value (`emit`'s overloads).
        const entry: Listener = { event, listener: listener as (value: ThreadSummary | RunInfo) => void, module };
        run.listeners.add(entry);
        return this.#own(module, () => run.listeners.delete(entry));
      },
      views: {
        load: (name) => {
          if (name !== "views.json") {
            throw new Error(text.views.loadOnly(String(name)));
          }
          const { manifest } = this.#context;
          module.readManifest = manifest;
          return InitViews.load(manifest, run.file);
        },
        use: (views) => {
          if (!(views instanceof InitViews)) {
            throw new Error(text.views.notViews);
          }
          // Later changes to `views` are not shown: the call says when they are done.
          const used = { views: InitViews.copy(views, run.file), module };
          run.used.push(used);
          this.#changed();
          return this.#own(
            module,
            changedIn(() => {
              run.used.splice(run.used.indexOf(used), 1);
            }),
          );
        },
        transform: (transform) => {
          const entry: Transform = { transform };
          run.transforms = [...run.transforms, entry];
          this.#changed();
          return this.#own(
            module,
            changedIn(() => {
              run.transforms = run.transforms.filter((candidate) => candidate !== entry);
            }),
          );
        },
      },
      workspace: {
        get id() {
          return context().workspaceId;
        },
        get folders() {
          const { folders } = context();
          module.readFolders = JSON.stringify(folders);
          return folders;
        },
      },
      jobs: {
        list: () => jobsState()?.jobs ?? [],
        get: (name) => jobsState()?.jobs.find((job) => job.name === name),
        get error() {
          return jobsState()?.error ?? null;
        },
        run: (name) => jobActions(host.client, context().workspaceId).run(name),
        kill: (name) => jobActions(host.client, context().workspaceId).kill(name),
        enable: (name, enabled) => jobActions(host.client, context().workspaceId).enable(name, enabled),
      },
      panel: (id, node) => {
        const parsed = parseLayout(node, `panels.${id}`);
        if (!parsed.ok) {
          throw new Error(text.invalid(parsed.error));
        }
        const { title } = parsed.value.props;
        const resolved: ResolvedPanel = {
          id,
          title: typeof title === "string" ? title : id,
          // Checked by `parseLayout` just above.
          node: node as LayoutNode,
          tree: parsed.value,
          init: run.file,
        };
        run.panels.set(id, [...(run.panels.get(id) ?? []), resolved]);
        this.#changed();
        return this.#own(
          module,
          changedIn(() => {
            const remaining = run.panels.get(id)?.filter((panel) => panel !== resolved) ?? [];
            if (remaining.length === 0) run.panels.delete(id);
            else run.panels.set(id, remaining);
          }),
        );
      },
      run: (name, args = []) => host.commands.run(name, args, scopesAt(document.activeElement)),
      onCleanup: (cleanup) => {
        this.#own(module, cleanup);
      },
    };
  }

  /**
   * The window's views (UI-267): the latest `use` (the workspace's file over the user's), else `views.json`'s, then
   * every transform, the user's file's first, each in registration order; a failing transform is skipped and becomes
   * its file's error. `undefined` when no file uses or transforms views.
   */
  #views(): InitSnapshot["views"] {
    const { user, workspace } = this.#runs;
    this.#transformErrors = { user: undefined, workspace: undefined };
    const used = workspace.used.at(-1) ?? user.used.at(-1);
    const transforms = FILES.flatMap((file) =>
      this.#runs[file].transforms.map(({ transform }) => ({ file, transform })),
    );
    if (used === undefined && transforms.length === 0) {
      return undefined;
    }
    // Views a file used are those of the manifest it read: until it runs again with a new one, the frame shows
    // `views.json`'s own, so the window never mixes views of two manifests.
    const manifest = used === undefined ? this.#context.manifest : used.module.readManifest;
    let views = used?.views ?? InitViews.load(manifest, "user");
    for (const { file, transform } of transforms) {
      // Each transform changes a copy, so one that throws halfway changes nothing.
      const given = InitViews.copy(views, file);
      try {
        const next: unknown = transform(given);
        if (next !== undefined && !(next instanceof InitViews)) {
          throw new Error(text.views.notViews);
        }
        views = next === undefined || next === given ? given : InitViews.copy(next, file);
      } catch (error) {
        this.#transformErrors[file] ??= text.views.transform(errorMessage(error));
      }
    }
    const defaultId = views.default ?? "";
    return {
      manifest,
      views: { views: views.listed, defaultId, panels: views.panels, error: undefined },
    };
  }

  #changed(): void {
    const { user, workspace } = this.#runs;
    const views = this.#views();
    this.#snapshot = {
      bindings: { user: user.bindings, workspace: workspace.bindings },
      views,
      panels: [...user.panels.values(), ...workspace.panels.values()].flatMap((stack) => stack.slice(-1)),
      errors: FILES.flatMap((file) => {
        const failures = this.#runs[file].modules.flatMap(({ name, error }) =>
          error === undefined ? [] : [{ file, ...(name === undefined ? {} : { module: name }), message: error }],
        );
        const message = this.#errors[file] ?? (failures.length === 0 ? this.#transformErrors[file] : undefined);
        return message === undefined ? failures : [{ file, message }, ...failures];
      }),
    };
    for (const listener of [...this.#listeners]) {
      listener();
    }
  }
}
