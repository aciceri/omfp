/**
 * The kernel: the store, the workspaces (the workspaces root's visible directories, then the command line's) with
 * their hosts, the stored threads with their topic logs and hosts, the `index` topic, the method and topic registries,
 * and the connected windows. It implements `KernelContext` (`context.ts`), which every feature module receives; the
 * protocol's methods and topics beyond `index` and `windows.answer` come from the features (`features/index.ts`).
 * Every change of a workspace or a thread summary is pushed to the index as `workspace_upserted` / `thread_upserted`
 * / `thread_removed`.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { ThreadEvent } from "@omfp/core";
import type { IndexEvent, IndexSnapshot, Settings, Theme, ThreadSummary, Workspace } from "@omfp/protocol";
import { type KernelCall, KernelMethodsForHosts, type ModelChoice, type ThreadInit } from "../contracts.ts";
import { HostStandby } from "../host-standby.ts";
import { narrowTools } from "../pi/tool-names.ts";
import { RpcFailure } from "../rpc.ts";
import { TelemetryHub } from "../telemetry/hosts.ts";
import type { TelemetryVersions } from "../telemetry/sdk.ts";
import { emitLog, Severity } from "../telemetry/signals.ts";
import { type DeclaredSettings, mergeSettings } from "../workspace/settings.ts";
import type {
  CallContext,
  Feature,
  FeatureStore,
  HostHandler,
  HostHandlers,
  HostOrigin,
  IndexTopic,
  KernelContext,
  KernelPaths,
  NewThread,
  ThreadRegistry,
  ThreadStop,
  WorkspaceRegistry,
} from "./context.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { EventLog } from "./event-log.ts";
import { ulid, workspaceId } from "./ids.ts";
import { checkWorkspaceCall } from "./principals.ts";
import { Methods, Topics } from "./registry.ts";
import { Routes } from "./routes.ts";
import { type Migrations, Store, type ThreadRow, type WorkspaceRow } from "./store.ts";
import { ThreadRuntime } from "./threads.ts";
import { UserHostRuntime } from "./user-host.ts";
import { Windows } from "./windows.ts";
import { type HostTiming, topLevelFolders, uniqueName, WorkspaceRuntime } from "./workspaces.ts";

/** Index events kept for replay. */
const INDEX_CAPACITY = 512;

/** How long a stopping daemon waits for its plugin hosts' `daemon/stopping` listeners. */
const STOPPING_MS = 3_000;

/** The plugin hosts' calls to the kernel, by method. */
class HostHandlerTable implements HostHandlers {
  readonly #handlers = new Map<string, HostHandler>();

  handle(method: string, handler: HostHandler): void {
    if (this.#handlers.has(method)) throw new Error(`the hosts' \`${method}\` is answered already`);
    this.#handlers.set(method, handler);
  }

  answer(method: string, from: HostOrigin, params: unknown): unknown {
    const handler = this.#handlers.get(method);
    if (handler === undefined) throw new RpcFailure("not_found", `no method ${method}`);
    return handler(from, params);
  }
}

/** Who a plugin host's `kernel.call` runs as. */
function hostCall(from: HostOrigin): CallContext {
  return from.kind === "user"
    ? { client: "user", connection: null, principal: { kind: "user" } }
    : {
        client: `workspace/${from.workspace.id}`,
        connection: null,
        principal: { kind: "workspace", workspaceId: from.workspace.id },
      };
}

/** How the kernel runs. */
export interface KernelOptions {
  /** The options the daemon was started with, as features see them. */
  daemon: DaemonOptions;
  versions: TelemetryVersions;
  paths: KernelPaths;
  /** Workspace folders besides the workspaces root's, in the left column's order. */
  workspaces: string[];
  /** The model of every thread; without one, threads cannot start. */
  model: ModelChoice | undefined;
  threadHost: URL | string;
  workspaceHost: URL | string;
  /** The user host's module (DMN-1272). */
  userHost: URL | string;
  timing: HostTiming;
  /** The statements of the features to install, which the store compares with its data as it opens (DMN-1722);
   * without them, each is compared when it migrates. */
  migrations?: Migrations;
  log: (line: string) => void;
}

/** One running kernel. */
export class Kernel implements KernelContext {
  readonly methods = new Methods((line) => this.log(line));
  readonly windows = new Windows();
  readonly http = new Routes();
  readonly topics = new Topics((name, frame) => this.windows.transient(name, frame));
  readonly store: FeatureStore;
  readonly index: IndexTopic;
  readonly threads: ThreadRegistry;
  readonly workspaces: WorkspaceRegistry;
  readonly user: UserHostRuntime;
  readonly hosts = new HostHandlerTable();
  /** The telemetry of the kernel and its hosts (DMN-1260); export failures go to the daemon's log only. */
  readonly telemetry: TelemetryHub;
  readonly paths: KernelPaths;
  readonly options: Readonly<DaemonOptions>;
  readonly #store: Store;
  readonly #indexLog: EventLog<IndexEvent, IndexSnapshot>;
  readonly #workspaces = new Map<string, WorkspaceRuntime>();
  /** New folders given a suffix while stored names await the user's declarations. */
  readonly #provisionalNames = new Map<WorkspaceRuntime, string>();
  /** Every thread of a known workspace, oldest first. */
  readonly #threads = new Map<string, ThreadRuntime>();
  /** Stored threads whose workspace may still be declared by the user host (DMN-1714). */
  readonly #unbound = new Map<string, ThreadRow[]>();
  readonly #restoreListeners: ((threads: readonly ThreadRuntime[]) => void)[] = [];
  readonly #threadListeners = new Set<(thread: ThreadRuntime, event: ThreadEvent) => void>();
  /** Listeners of one thread's events, by thread id: an event reaches only its own thread's. */
  readonly #threadEventListeners = new Map<string, Set<(event: ThreadEvent, thread: ThreadRuntime) => void>>();
  readonly #stoppedListeners = new Set<(thread: ThreadRuntime, how: ThreadStop) => void>();
  /** Summary fields of features (`ThreadRegistry.extend`). */
  readonly #summaryParts: ((thread: ThreadRuntime) => Partial<ThreadSummary>)[] = [];
  /** Host init fields of features (`ThreadRegistry.extendInit`). */
  readonly #initParts: ((thread: ThreadRuntime) => Partial<ThreadInit>)[] = [];
  readonly #noticeListeners = new Set<(workspace: WorkspaceRuntime, name: string, payload: unknown) => void>();
  readonly #hostExitListeners = new Set<(workspace: WorkspaceRuntime) => void>();
  readonly #addedListeners = new Set<(workspace: WorkspaceRuntime) => void>();
  readonly #hostStartListeners = new Set<(workspace: WorkspaceRuntime) => void>();
  readonly #stopListeners: (() => void | Promise<void>)[] = [];
  readonly #threadStandby: HostStandby;
  /** A plugin awaiting its kernel call can be the init that a cold thread start would wait for. */
  readonly #pluginCall = new AsyncLocalStorage<{ pending: boolean }>();
  #started = false;

  constructor(private readonly config: KernelOptions) {
    this.telemetry = new TelemetryHub(config.versions, (line) => config.log(line));
    this.paths = config.paths;
    this.options = config.daemon;
    this.#threadStandby = new HostStandby(config.threadHost, config.timing.deadlineMs);
    mkdirSync(join(config.paths.dataDir, "pi-agent"), { recursive: true });
    this.#store = new Store(join(config.paths.dataDir, "omfp.sqlite"), config.migrations);
    this.store = this.#store;
    this.index = this.#indexTopic();
    this.threads = this.#threadRegistry();
    this.workspaces = this.#workspaceRegistry();
    this.hosts.handle(KernelMethodsForHosts.call, (from, params) => {
      const { method, params: callParams } = params as KernelCall;
      checkWorkspaceCall(method);
      const scope = { pending: true };
      return this.#pluginCall.run(scope, async () => {
        try {
          return await this.methods.call(method, callParams, hostCall(from));
        } finally {
          // Detached work inherited from the call must not retain the exemption after it answers.
          scope.pending = false;
        }
      });
    });
    this.user = new UserHostRuntime(config.paths.userInit, {
      entry: config.userHost,
      timing: config.timing,
      dataDir: config.paths.dataDir,
      handlers: this.hosts,
      log: (line) => this.log(line),
      telemetry: this.telemetry,
      loaded: ({ localWorkspaces }) => {
        if (!this.#started) return;
        if (localWorkspaces !== undefined) this.#declareWorkspaces(localWorkspaces);
        // A stored workspace not discovered this time must not keep its name reserved.
        for (const [workspace, provisional] of this.#provisionalNames) {
          if (this.#workspaces.get(workspace.id) !== workspace || workspace.name !== provisional) continue;
          const name = uniqueName(basename(workspace.row.path), (n) => n !== provisional && this.#nameTaken(n));
          if (name === provisional) continue;
          workspace.name = name;
          this.#storeWorkspace(workspace);
          this.workspaces.publish(workspace.id);
        }
        this.#provisionalNames.clear();
      },
    });
    this.user.onChange(() => this.#configureThreadStandby());
    this.#loadWorkspaces(Date.now());
    for (const row of this.#store.threads()) {
      const workspace = this.#workspaces.get(row.workspaceId);
      if (workspace !== undefined) this.#threads.set(row.id, this.#thread(row, workspace));
      else if (config.paths.userInit !== undefined) {
        const rows = this.#unbound.get(row.workspaceId) ?? [];
        rows.push(row);
        this.#unbound.set(row.workspaceId, rows);
      }
    }
    this.#indexLog = this.topics.log("index", this.#snapshot(), applyIndex, INDEX_CAPACITY);
    this.topics.define("index", async (id) => {
      if (id !== undefined) throw new RpcFailure("bad_request", `unknown topic \`index/${id}\``);
      // Windows restore their destination from the very first snapshot, not subsequent upserts.
      await this.user.ready();
      return this.#indexLog;
    });
    this.methods.define("windows.answer", (params, call) => this.windows.answer(params, call));
  }

  /** Writes `line` to the daemon's log and, with telemetry on, as a log record in the active span (DMN-1265). */
  log(line: string): void {
    this.config.log(line);
    emitLog(line, Severity.warn);
  }

  #scriptEnv: Record<string, string> = {};

  scriptEnv(): Record<string, string> {
    return { ...this.#scriptEnv };
  }

  /** Sets what {@link scriptEnv} answers, once the daemon listens. */
  setScriptEnv(variables: Record<string, string>): void {
    this.#scriptEnv = variables;
  }

  onStop(listener: () => void | Promise<void>): void {
    this.#stopListeners.push(listener);
  }

  /** Installs features, in order. */
  install(features: readonly Feature[]): void {
    for (const feature of features) feature.install(this);
  }

  /** Starts every workspace host; one that fails is restarted by its supervisor, or answers calls with its error. */
  start(): void {
    this.#started = true;
    this.user.start();
    this.#configureThreadStandby();
    // A failed start is logged by the host's `exited` hook.
    for (const workspace of this.#workspaces.values()) workspace.host.start().catch(() => {});
  }

  /** Applies the user's current declaration, including init reloads and a user host going away (DMN-1447). */
  #configureThreadStandby(): void {
    if (!this.#started) return;
    const settings = this.user.registry.settings.reduce<DeclaredSettings>(
      (all, { declared }) => mergeSettings(all, declared),
      {},
    );
    void this.#threadStandby.setEnabled(settings.threads?.prewarm === 1);
  }

  /**
   * Tells the plugin hosts (`daemon/stopping`, waited for {@link STOPPING_MS} at most) and the features (one that
   * fails is only logged), then terminates every host (each first exports its telemetry), threads refusing to start
   * again, waits for what the features' stops returned (their processes ending) and for the hosts' last exports, closes
   * the store and exports the kernel's own telemetry.
   */
  async stop(): Promise<void> {
    this.#started = false;
    void this.#threadStandby.setEnabled(false);
    await Promise.all([
      this.user.stopping(STOPPING_MS),
      ...[...this.#workspaces.values()].map((workspace) => workspace.stopping(STOPPING_MS)),
    ]);
    const failed = (error: unknown) => this.log(`stopping: ${error instanceof Error ? error.message : String(error)}`);
    const pending: Promise<void>[] = [];
    for (const listener of this.#stopListeners) {
      try {
        const stopped = listener();
        if (stopped instanceof Promise) pending.push(stopped.catch(failed));
      } catch (error) {
        failed(error);
      }
    }
    // Each thread host ends its shell commands before it goes (`onDrain`).
    for (const thread of this.#threads.values()) pending.push(thread.close());
    this.user.stop();
    for (const workspace of this.#workspaces.values()) workspace.host.stop();
    await Promise.all([...pending, this.telemetry.flushHosts()]);
    this.#store.close();
    await this.telemetry.shutdown();
  }

  /**
   * The workspaces root's visible directories (sorted) and the command line's, resolved, without duplicates and
   * without those `workspaces.remove` forgot (a command line folder comes back); stored places first, in their order,
   * then new folders in scan order.
   */
  #loadWorkspaces(now: number): void {
    const home = this.paths.home;
    const fromHome: string[] = [];
    if (home !== undefined) {
      mkdirSync(home, { recursive: true });
      for (const folder of topLevelFolders(home)) fromHome.push(workspaceFolder(folder.path));
    }
    const fromCommandLine = this.config.workspaces.map(workspaceFolder);
    const rows = new Map<string, WorkspaceRow>();
    for (const path of [...fromHome, ...fromCommandLine]) {
      const id = workspaceId(path);
      if (rows.has(id)) continue;
      const row = this.#store.workspace(id, path, now);
      if (row.removedAt !== null && !fromCommandLine.includes(path)) continue;
      rows.set(id, row);
    }
    const reserved = this.paths.userInit === undefined ? undefined : this.#store.workspaceNames();
    const placed = [...rows.values()].filter((row) => row.position !== null);
    placed.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    for (const row of [...placed, ...[...rows.values()].filter((row) => row.position === null)]) {
      this.#addWorkspace(row, reserved);
    }
  }

  /**
   * The user host loads after the initial scan, before the first index snapshot reaches a client. Bring
   * back each newly declared workspace with its stored name, place and threads, then start its host (DMN-1714).
   * A reload or a lost user host never tears down a workspace.
   */
  #declareWorkspaces(paths: string[]): void {
    const added: WorkspaceRuntime[] = [];
    const reserved = this.#store.workspaceNames();
    const ordered = this.#ordered();
    for (const path of paths) {
      const id = workspaceId(path);
      if (this.#workspaces.has(id)) continue;
      try {
        added.push(this.#addWorkspace(this.#store.workspace(id, path, Date.now()), reserved));
      } catch (error) {
        this.log(`workspaces.local(${path}): ${String(error)}`);
      }
    }
    if (added.length === 0) return;
    added.sort((a, b) => (a.row.position ?? Infinity) - (b.row.position ?? Infinity));
    const restored: ThreadRuntime[] = [];
    for (const workspace of added) {
      ordered.splice(workspace.row.position ?? ordered.length, 0, workspace);
      for (const row of this.#unbound.get(workspace.id) ?? []) {
        const thread = this.#thread(row, workspace);
        this.#threads.set(row.id, thread);
        restored.push(thread);
      }
      this.#unbound.delete(workspace.id);
    }
    if (restored.length > 0) for (const restore of this.#restoreListeners) restore(restored);
    this.#place(ordered, new Set(added));
    for (const thread of restored) this.threads.publish(thread.id);
    for (const workspace of added) {
      workspace.host.start().catch(() => {}); // Logged by the host's `exited` hook.
    }
  }

  /** Makes `row` a workspace, last in the column, named by its stored name or its folder's, made unique. */
  #addWorkspace(row: WorkspaceRow, reserved?: ReadonlySet<string>): WorkspaceRuntime {
    const name =
      row.name !== null && !this.#nameTaken(row.name)
        ? row.name
        : uniqueName(
            basename(row.path),
            (candidate) => this.#nameTaken(candidate) || reserved?.has(candidate) === true,
          );
    const workspace = new WorkspaceRuntime(row, name, this.#workspaces.size, {
      entry: this.config.workspaceHost,
      timing: this.config.timing,
      dataDir: this.paths.dataDir,
      userInit: this.paths.userInit,
      log: (line) => this.log(line),
      telemetry: this.telemetry,
      handlers: this.hosts,
      notice: (from, name, payload) => {
        for (const listener of [...this.#noticeListeners]) listener(from, name, payload);
      },
      exited: (from) => {
        for (const listener of [...this.#hostExitListeners]) listener(from);
      },
      started: (from) => {
        for (const listener of [...this.#hostStartListeners]) listener(from);
      },
    });
    this.#workspaces.set(row.id, workspace);
    if (reserved !== undefined && row.name === null && name !== basename(row.path)) {
      this.#provisionalNames.set(workspace, name);
    }
    this.#storeWorkspace(workspace);
    for (const listener of [...this.#addedListeners]) listener(workspace);
    return workspace;
  }

  /** Whether a workspace is named `name`. */
  readonly #nameTaken = (name: string): boolean =>
    [...this.#workspaces.values()].some((workspace) => workspace.name === name);

  /** Writes a workspace's name and place, as a workspace (not removed). */
  #storeWorkspace(workspace: WorkspaceRuntime): void {
    this.#store.updateWorkspace({
      id: workspace.id,
      name: workspace.name,
      position: workspace.position,
      removedAt: null,
    });
  }

  /** The workspaces in the column's order. */
  #ordered(): WorkspaceRuntime[] {
    return [...this.#workspaces.values()].sort((a, b) => a.position - b.position);
  }

  /** Numbers `ordered` from 0, publishing new workspaces and those whose place changed. */
  #place(ordered: WorkspaceRuntime[], added?: Set<WorkspaceRuntime>): void {
    ordered.forEach((workspace, position) => {
      if (workspace.position !== position) {
        workspace.position = position;
        this.#storeWorkspace(workspace);
      } else if (!added?.has(workspace)) return;
      this.index.upsertWorkspace(this.workspaces.dto(workspace));
    });
  }

  #thread(row: ThreadRow, workspace: WorkspaceRuntime): ThreadRuntime {
    return new ThreadRuntime(row, {
      dataDir: this.paths.dataDir,
      model: this.config.model,
      imageBase: this.http.imageBase,
      entry: this.config.threadHost,
      timing: this.config.timing,
      standby: this.#threadStandby,
      workspace,
      log: (line) => this.log(line),
      telemetry: this.telemetry,
      now: () => this.options.clock?.now() ?? Date.now(),
      parts: (thread) => Object.assign({}, ...this.#summaryParts.map((part) => part(thread))),
      initParts: (thread) => Object.assign({}, ...this.#initParts.map((part) => part(thread))),
      readyForHost: async () => {
        if (this.#pluginCall.getStore()?.pending !== true) await this.user.ready();
      },
      changed: (thread) => {
        if (this.#threads.get(thread.id) === thread) this.index.upsertThread(thread.summary());
      },
      event: (thread, event) => {
        // A listener may stop itself while it runs: a `Set` iteration skips the deleted entry.
        for (const listener of this.#threadListeners) listener(thread, event);
        const own = this.#threadEventListeners.get(thread.id);
        if (own !== undefined) for (const listener of own) listener(event, thread);
      },
      callKernel: (thread, method, params) => {
        const call: CallContext = {
          client: `thread/${thread.id}`,
          connection: null,
          principal: { kind: "agent", threadId: thread.id },
        };
        return this.methods.call(method, params, call);
      },
    });
  }

  /** The threads of a workspace, by their place (then oldest first). */
  #threadIds(workspaceId: string): string[] {
    return [...this.#threads.values()]
      .filter((thread) => thread.row.workspaceId === workspaceId)
      .sort((a, b) => a.row.position - b.row.position || a.row.createdAt - b.row.createdAt)
      .map((thread) => thread.id);
  }

  #snapshot(): IndexSnapshot {
    return {
      workspaces: this.#ordered().map((workspace) => this.workspaces.dto(workspace)),
      threads: [...this.#threads.values()].map((thread) => thread.summary()),
      // Before the user host and the theme file loaded: the values a daemon without them sends.
      theme: { css: null },
      settings: { ui: {}, keymap: [], error: null },
      init: null,
      widgets: [],
      models: null,
      login: null,
    };
  }

  #indexTopic(): IndexTopic {
    const log = () => this.#indexLog;
    const push = (event: IndexEvent) => {
      log().push(event);
    };
    return {
      get state() {
        return log().state;
      },
      push,
      upsertWorkspace: (workspace: Workspace) => push({ kind: "workspace_upserted", workspace }),
      removeWorkspace: (workspaceId: string) => push({ kind: "workspace_removed", workspaceId }),
      upsertThread: (thread: ThreadSummary) => push({ kind: "thread_upserted", thread }),
      removeThread: (threadId: string) => push({ kind: "thread_removed", threadId }),
      setTheme: (theme: Theme) => push({ kind: "theme_changed", theme }),
      setSettings: (settings: Settings) => push({ kind: "settings_changed", settings }),
    };
  }

  #threadRegistry(): ThreadRegistry {
    return {
      get: (id) => this.#threads.get(id),
      require: (id) => {
        const thread = this.#threads.get(id);
        if (thread === undefined) throw new RpcFailure("not_found", `no thread \`${id}\``);
        return thread;
      },
      list: () => [...this.#threads.values()],
      unboundIds: () => new Set([...this.#unbound.values()].flatMap((rows) => rows.map((row) => row.id))),
      onRestore: (listener) => {
        listener(this.threads.list());
        this.#restoreListeners.push(listener);
      },
      recoverInterruptions: (recover) => {
        const restore = (row: ThreadRow) => {
          const at = recover(row.id, row.interruptedAt);
          if (at === row.interruptedAt) return;
          row.interruptedAt = at;
          this.#store.updateThread(row);
          if (this.#threads.has(row.id)) this.threads.publish(row.id);
        };
        for (const thread of this.#threads.values()) restore(thread.row);
        for (const rows of this.#unbound.values()) rows.forEach(restore);
      },
      create: (spec: NewThread) => {
        const workspace = this.workspaces.require(spec.workspaceId);
        const title = spec.title?.trim() ?? "";
        const parent = spec.parent === undefined ? undefined : this.threads.require(spec.parent.threadId);
        const now = Date.now();
        const row: ThreadRow = {
          id: ulid(now),
          workspaceId: workspace.id,
          // Untitled until its first admitted message names it (DMN-1070).
          title,
          titleSource: title === "" ? "placeholder" : "set",
          client: spec.client,
          createdBy: spec.createdBy ?? { kind: "user" },
          createdAt: now,
          updatedAt: now,
          position: this.#threadIds(workspace.id).length,
          archivedAt: null,
          interruptedAt: null,
          forkedFrom: spec.forkedFrom ?? null,
          parentThreadId: parent?.id ?? null,
          readOnly: parent !== undefined && spec.parent?.readOnly === true,
          depth: parent === undefined ? 0 : parent.row.depth + 1,
          tools: narrowTools(spec.tools ?? null, parent?.row.tools ?? null),
          ephemeral: spec.ephemeral === true,
        };
        this.#store.insertThread(row);
        const thread = this.#thread(row, workspace);
        this.#threads.set(row.id, thread);
        this.index.upsertThread(thread.summary());
        this.index.upsertWorkspace(this.workspaces.dto(workspace));
        return thread;
      },
      remove: (id) => {
        const thread = this.threads.require(id);
        this.#threads.delete(id);
        thread.close(new RpcFailure("not_found", `thread ${id} was deleted`));
        for (const listener of [...this.#stoppedListeners]) listener(thread, "remove");
        this.#store.deleteThread(id);
        this.index.removeThread(id);
        this.index.upsertWorkspace(this.workspaces.dto(thread.workspace));
      },
      stop: (id, cascade, caller) => {
        const first = this.threads.require(id);
        const how: ThreadStop = cascade ? "cascade" : "stop";
        const heard = (thread: ThreadRuntime) => {
          for (const listener of [...this.#stoppedListeners]) listener(thread, how);
        };
        const visited: ThreadRuntime[] = [];
        const visit = (thread: ThreadRuntime) => {
          if (visited.includes(thread)) return;
          visited.push(thread);
          // The asking agent's own host waits for its turn to settle: stopping it now would lose the call's answer
          // (DMN-1078).
          if (thread.id !== caller) thread.stop();
          if (!cascade) return;
          for (const child of this.#threads.values()) {
            const { createdBy } = child.row;
            if (createdBy.kind === "thread" && createdBy.threadId === thread.id) visit(child);
          }
        };
        visit(first);
        for (const thread of visited) {
          if (thread.id !== caller) {
            heard(thread);
            continue;
          }
          void thread.settledTurn().then(() => {
            if (this.#threads.get(thread.id) !== thread) return;
            thread.stop();
            heard(thread);
          });
        }
        return visited.map((thread) => thread.id);
      },
      onStopped: (listener) => {
        this.#stoppedListeners.add(listener);
        return () => {
          this.#stoppedListeners.delete(listener);
        };
      },
      extend: (part) => {
        this.#summaryParts.push(part);
      },
      extendInit: (part) => {
        this.#initParts.push(part);
      },
      publish: (id) => this.index.upsertThread(this.threads.require(id).summary()),
      update: (id, patch) => {
        const thread = this.threads.require(id);
        const moved = patch.position !== undefined && patch.position !== thread.row.position;
        Object.assign(thread.row, patch);
        this.#store.updateThread(thread.row);
        this.index.upsertThread(thread.summary());
        if (moved) this.index.upsertWorkspace(this.workspaces.dto(thread.workspace));
        return thread;
      },
      move: (id, workspaceId, position) => {
        const thread = this.threads.require(id);
        const target = this.workspaces.require(workspaceId);
        const source = thread.workspace;
        thread.rebind(target);
        thread.row.position = position;
        this.#store.updateThread(thread.row);
        this.index.upsertThread(thread.summary());
        this.index.upsertWorkspace(this.workspaces.dto(source));
        if (target !== source) this.index.upsertWorkspace(this.workspaces.dto(target));
        return thread;
      },
      onEvent: (listener) => {
        this.#threadListeners.add(listener);
        return () => {
          this.#threadListeners.delete(listener);
        };
      },
      onThreadEvent: (threadId, listener) => {
        let listeners = this.#threadEventListeners.get(threadId);
        if (listeners === undefined) {
          listeners = new Set();
          this.#threadEventListeners.set(threadId, listeners);
        }
        listeners.add(listener);
        return () => {
          const current = this.#threadEventListeners.get(threadId);
          if (current === undefined) return;
          current.delete(listener);
          if (current.size === 0) this.#threadEventListeners.delete(threadId);
        };
      },
    };
  }

  #workspaceRegistry(): WorkspaceRegistry {
    const parts: ((workspace: WorkspaceRuntime) => Partial<Workspace>)[] = [];
    const removedListeners = new Set<(workspace: WorkspaceRuntime) => void>();
    const registry: WorkspaceRegistry = {
      get: (id) => this.#workspaces.get(id),
      require: (id) => {
        const workspace = this.#workspaces.get(id);
        if (workspace === undefined) throw new RpcFailure("not_found", `no workspace \`${id}\``);
        return workspace;
      },
      list: () => this.#ordered(),
      create: (path, name) => {
        const folder = workspaceFolder(path);
        const known = this.#workspaces.get(workspaceId(folder));
        if (known !== undefined) return known;
        if (name !== undefined && this.#nameTaken(name)) {
          throw new RpcFailure("conflict", `a workspace is already named ${JSON.stringify(name)}`);
        }
        const row = this.#store.workspace(workspaceId(folder), folder, Date.now());
        // A removed workspace that comes back is placed last, with the name asked for, else its folder's.
        const workspace = this.#addWorkspace({ ...row, name: name ?? null, position: null, removedAt: null });
        this.index.upsertWorkspace(registry.dto(workspace));
        if (this.#started) workspace.host.start().catch(() => {}); // Logged by the host's `exited` hook.
        return workspace;
      },
      remove: (id) => {
        const workspace = registry.require(id);
        workspace.host.stop();
        this.#workspaces.delete(id);
        this.#store.updateWorkspace({ id, name: workspace.name, position: null, removedAt: Date.now() });
        for (const listener of [...removedListeners]) listener(workspace);
        for (const thread of [...this.#threads.values()]) {
          if (thread.row.workspaceId !== id) continue;
          this.#threads.delete(thread.id);
          thread.stop();
          this.index.removeThread(thread.id);
        }
        this.index.removeWorkspace(id);
        this.#place(this.#ordered());
      },
      rename: (id, raw) => {
        const workspace = registry.require(id);
        const name = raw.trim();
        if (name === "") throw new RpcFailure("bad_request", "a workspace name cannot be empty");
        if (name === workspace.name) return workspace;
        if (this.#nameTaken(name)) {
          throw new RpcFailure("conflict", `a workspace is already named ${JSON.stringify(name)}`);
        }
        workspace.name = name;
        this.#storeWorkspace(workspace);
        this.index.upsertWorkspace(registry.dto(workspace));
        return workspace;
      },
      reorder: (id, beforeId) => {
        const workspace = registry.require(id);
        if (beforeId === id) throw new RpcFailure("bad_request", "a workspace cannot go before itself");
        const before = beforeId === undefined ? undefined : registry.require(beforeId);
        const others = this.#ordered().filter((other) => other !== workspace);
        const at = before === undefined ? others.length : others.indexOf(before);
        this.#place([...others.slice(0, at), workspace, ...others.slice(at)]);
      },
      rescan: (id) => {
        const workspace = registry.require(id);
        const before = JSON.stringify(workspace.folders);
        workspace.rescan();
        if (JSON.stringify(workspace.folders) !== before) this.index.upsertWorkspace(registry.dto(workspace));
        return workspace;
      },
      dto: (workspace) =>
        Object.assign(workspace.dto(this.#threadIds(workspace.id)), ...parts.map((part) => part(workspace))),
      extend: (part) => {
        parts.push(part);
      },
      publish: (id) => this.index.upsertWorkspace(registry.dto(registry.require(id))),
      call: (id, method, params, deadlineMs) => registry.require(id).callHost(method, params, deadlineMs),
      onNotice: (listener) => {
        this.#noticeListeners.add(listener);
        return () => {
          this.#noticeListeners.delete(listener);
        };
      },
      onAdded: (listener) => {
        this.#addedListeners.add(listener);
        return () => {
          this.#addedListeners.delete(listener);
        };
      },
      onRemoved: (listener) => {
        removedListeners.add(listener);
        return () => {
          removedListeners.delete(listener);
        };
      },
      onHostExited: (listener) => {
        this.#hostExitListeners.add(listener);
        return () => {
          this.#hostExitListeners.delete(listener);
        };
      },
      onHostStarted: (listener) => {
        this.#hostStartListeners.add(listener);
        return () => {
          this.#hostStartListeners.delete(listener);
        };
      },
    };
    return registry;
  }
}

/** The absolute, resolved path of a workspace folder; throws unless it is a directory. */
function workspaceFolder(path: string): string {
  const resolved = realpathSync(path);
  if (!statSync(resolved).isDirectory()) throw new Error(`workspace ${path} is not a directory`);
  return resolved;
}

/** The `index` reducer (port of the Rust daemon's `apply_index`). */
function applyIndex(state: IndexSnapshot, event: IndexEvent): IndexSnapshot {
  switch (event.kind) {
    case "workspace_upserted":
      return { ...state, workspaces: upsert(state.workspaces, event.workspace) };
    case "workspace_removed":
      return { ...state, workspaces: state.workspaces.filter((workspace) => workspace.id !== event.workspaceId) };
    case "thread_upserted":
      return { ...state, threads: upsert(state.threads, event.thread) };
    case "thread_removed":
      return { ...state, threads: state.threads.filter((thread) => thread.id !== event.threadId) };
    case "theme_changed":
      return { ...state, theme: event.theme };
    case "settings_changed":
      return { ...state, settings: event.settings };
    case "init_changed":
      return { ...state, init: event.init ?? null };
    case "widgets_changed":
      return { ...state, widgets: event.widgets };
    case "models_changed":
      return { ...state, models: event.models };
    case "login_changed":
      return { ...state, login: event.login ?? null };
  }
}

function upsert<T extends { id: string }>(items: T[], item: T): T[] {
  const at = items.findIndex((existing) => existing.id === item.id);
  return at < 0 ? [...items, item] : items.with(at, item);
}
