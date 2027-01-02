/**
 * `KernelContext`: what a feature module (`src/features/<name>.ts`, exporting `install(k: KernelContext): void`) gets
 * from the kernel. Every protocol method, topic and table beyond the kernel's core lives in a feature; the kernel only
 * runs connections, hosts, the store and the `index` topic. Features are installed once, in `features/index.ts` order,
 * before the daemon listens.
 *
 * - `methods`: `define(name, handler)` adds a protocol method; `handler(params, call)` gets the params as sent (check
 *   them with `Params`, `errors.ts`) and the `CallContext` (who calls: a window, an agent of a thread, or a workspace's
 *   `init.ts` code), returns the result or throws `RpcFailure(code, message)` / `ProtocolError(body)`. A window calls
 *   through its WebSocket; a thread host or a workspace host through `kernel.call` (`contracts.ts`), so agents reach
 *   every method a window does. `call(name, params, call)` runs a method as `call` would.
 * - `topics`: `define(prefix, provider)` adds the topics `<prefix>` / `<prefix>/<id>`; `provider(id)` returns (or
 *   resolves to) a `TopicSource`, usually an `EventLog` made with `topics.log(name, state, apply)`: the log numbers
 *   events, folds them into the topic's state, and gives subscribers snapshots, replays and `resync_required` with the
 *   kernel's outbound limit. `newEpoch` on a log makes resuming clients take a snapshot. `transient(name, event)` sends
 *   a `transient` frame to the windows following the topic.
 * - `windows`: the connected windows (after `system.hello`); `request(connection, request)` sends a `window_request`
 *   and resolves with the window's `windows.answer`; `notify` sends one that takes no answer; `broadcast` sends a
 *   frame to every window; `onClosed` hears a window go.
 * - `store`: `db` (`bun:sqlite`) and `migrate(feature, statements)`, see `store.ts`.
 * - `index`: the `index` topic: its state and helpers that push `workspace_upserted`, `thread_upserted`, … .
 * - `threads`: every thread (`ThreadRuntime`, `threads.ts`: its row, topic log, summary, host); `create` stores one
 *   and publishes it, `remove` deletes it, `update` changes its title or last use (stored, published), `stop` stops it
 *   (with its spawned tree on `cascade`), `onStopped` hears those stops and removals, `onEvent` hears every
 *   `ThreadEvent` pushed to any thread (for features that watch all threads), `onThreadEvent(id, …)` only one thread's
 *   (for followers of one thread: waits, prompt jobs, a live call); `extend` adds a feature's fields to every summary,
 *   `publish` sends one again.
 * - `workspaces`: every workspace (`WorkspaceRuntime`, `workspaces.ts`: its folder, host, last `Registry` of what its
 *   init files define — methods, views, widgets, keys, jobs, …); `create(path)` adds one and starts its host,
 *   `remove` stops and forgets it, `dto` is its protocol view, `call(id, method, params)` calls its host
 *   (`WorkspaceMethods`: `workspace.reload`, `workspace.job_run`, …), `onNotice` hears its hosts' notices
 *   (`workspace.registry`, `workspace.job_output`, `workspace.job_ended`).
 * - `http`: `route(prefix, handler)` serves `prefix` and the paths under `prefix/` (longest prefix wins, before the
 *   kernel's own answers); `widgetBase` and `fileBase` are the per-start secret bases `system.hello` reports.
 * - `user`: the user host (DMN-1272): the user's init file loaded alone, its last `Registry` (what it declares
 *   daemon-wide: `ctx.settings`, `ctx.keys.bind`, the methods windows reach with `user.call`), `ready`, `reload`,
 *   `call`, `onChange` and `onExited`.
 * - `hosts`: `handle(method, handler)` answers a call of the plugin hosts (the user host and the workspace hosts) to
 *   the kernel (`KernelMethodsForHosts`); `handler(from, params)` learns which host called.
 * - `telemetry`: the kernel's and its hosts' OpenTelemetry (DMN-1260), set from the user's `telemetry` setting.
 * - `paths`, `options`, `log`, `onStop`.
 */

import type { Database } from "bun:sqlite";
import type { ThreadEvent } from "@omfp/core";
import type {
  CreatedBy,
  ForkOrigin,
  IndexEvent,
  IndexSnapshot,
  ServerFrame,
  Settings,
  Theme,
  ThreadSummary,
  WindowAnswer,
  WindowRequest,
  Workspace,
} from "@omfp/protocol";
import type { MethodCaller, Registry, ThreadInit, WorkspaceReady } from "../contracts.ts";
import type { TelemetryHub } from "../telemetry/hosts.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { EventLog, TopicSource } from "./event-log.ts";
import type { Migrations, ThreadRow } from "./store.ts";
import type { ThreadRuntime } from "./threads.ts";
import type { WorkspaceRuntime } from "./workspaces.ts";

/** Who calls a method. */
export type Principal =
  /** A window, by its connection number (the `connection` of its `system.hello` result). */
  | { kind: "window"; connection: number }
  /** The agent of a thread, through its thread host's `kernel.call`. */
  | { kind: "agent"; threadId: string }
  /** A workspace's `init.ts` code or evals, through its workspace host's `kernel.call`. */
  | { kind: "workspace"; workspaceId: string }
  /** The user's init file's code in the user host, through its `kernel.call`. */
  | { kind: "user" };

/** One call of a method. */
export interface CallContext {
  /**
   * A window's `system.hello` client name; `thread/<id>` for an agent, `workspace/<id>` for a workspace host, `user`
   * for the user host.
   */
  client: string;
  /** The window's connection number; `null` for agents and workspaces. */
  connection: number | null;
  principal: Principal;
}

/** Answers one method: the result, or a thrown `RpcFailure` / `ProtocolError`. */
export type MethodHandler = (params: unknown, call: CallContext) => unknown;

/** Hears a settled method call: `error` is what it threw, `undefined` when it answered. */
export type CalledListener = (name: string, params: unknown, call: CallContext, error: unknown) => void;

/** The protocol's methods. */
export interface MethodRegistry {
  /** Adds `name`; throws when it is already defined. */
  define(name: string, handler: MethodHandler): void;
  has(name: string): boolean;
  /** Every defined method, sorted: what `system.hello` reports (`HelloResult.methods`). */
  names(): string[];
  /** Runs `name` as `call`; `bad_request` for a method nobody defined. */
  call(name: string, params: unknown, call: CallContext): Promise<unknown>;
  /** Calls `listener` after every `call` settles, unknown methods included; returns the function that stops it. */
  onCalled(listener: CalledListener): () => void;
}

/** Opens one topic of a prefix: `id` is what follows `<prefix>/`, `undefined` for the bare `<prefix>`. */
export type TopicProvider = (id: string | undefined) => TopicSource | Promise<TopicSource>;

/** The protocol's topics. */
export interface TopicRegistry {
  /** Adds the topics `<prefix>` and `<prefix>/<id>`; throws when the prefix is already defined. */
  define(prefix: string, provider: TopicProvider): void;
  /** The source of topic `name`; `bad_request` for an unknown prefix, whatever the provider throws otherwise. */
  open(name: string): Promise<TopicSource>;
  /** A new event log of topic `name` (a fresh epoch), folding events with `apply`; replays the last `capacity`. */
  log<E, S>(name: string, state: S, apply: (state: S, event: E) => S, capacity?: number): EventLog<E, S>;
  /** Sends a `transient` frame of topic `name` to every window following it, unless that window is behind. */
  transient(name: string, event: unknown): void;
}

/** A connected window: a connection that reported its state (DMN-1360). */
export interface WindowInfo {
  connection: number;
  /** Its `system.hello` client name. */
  client: string;
  /** Whether it masks a secret it is asked for (PRT-642). */
  secretInput: boolean;
  connectedAt: number;
  /** When it last sent a request or gained focus: the window the user used last has the greatest. */
  lastActiveAt: number;
  /** Whether it has the user's focus, as it last reported (`setFocus`); `false` until it reports. */
  focused: boolean;
}

/** The connected windows. */
export interface WindowRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Called with the ID if the signal aborts a pending request, after removing it. */
  onAbort?: (requestId: string) => void;
}

export interface WindowRegistry {
  /**
   * The windows connected now, in connection order: only connections that reported their state (`setFocus`), never
   * one that only said `system.hello` (DMN-1360).
   */
  connections(): WindowInfo[];
  /** Whether window `connection` is subscribed to topic `topic` now. */
  follows(connection: number, topic: string): boolean;
  /**
   * Sends `request` to window `connection` and resolves with its `windows.answer`; rejects `not_found` when the window
   * is not connected or goes before answering, `internal` after `timeoutMs` when given, or with the signal's reason
   * on abort. An already aborted signal sends nothing.
   */
  request(connection: number, request: WindowRequest, options?: WindowRequestOptions): Promise<WindowAnswer>;
  /** Sends a request that takes no answer (`notify`, `login_url`, `login_progress`); `false` when the window is gone. */
  notify(connection: number, request: WindowRequest): boolean;
  /** Sends `frame` to every connected window. */
  broadcast(frame: ServerFrame): void;
  /** Calls `listener` when a window's connection closes; returns the function that stops it. */
  onClosed(listener: (connection: number) => void): () => void;
  /**
   * Records a window's focus from what it reported; from then on the connection counts as a window (DMN-1360).
   * `onFocus` listeners hear changes only.
   */
  setFocus(connection: number, focused: boolean): void;
  /** Calls `listener` when a window gains or loses focus; returns the function that stops it. */
  onFocus(listener: (connection: number, focused: boolean) => void): () => void;
}

/** Tables of features in the kernel's SQLite file. */
export interface FeatureStore {
  readonly db: Database;
  /** Runs the statements of `feature` not run yet, in order (append, never edit a shipped statement). */
  migrate(feature: string, statements: readonly string[]): void;
}

/** The `index` topic. */
export interface IndexTopic {
  readonly state: IndexSnapshot;
  push(event: IndexEvent): void;
  upsertWorkspace(workspace: Workspace): void;
  removeWorkspace(workspaceId: string): void;
  upsertThread(thread: ThreadSummary): void;
  removeThread(threadId: string): void;
  setTheme(theme: Theme): void;
  setSettings(settings: Settings): void;
}

/** A thread to create. */
export interface NewThread {
  workspaceId: string;
  /** A set title; without one the thread is untitled until its first message names it. */
  title?: string;
  /** Who asked, as provenance: a window's client name, `thread/<id>`, … . */
  client: string | null;
  /** Default `{ kind: "user" }`. */
  createdBy?: CreatedBy;
  /** The thread it was forked from (`threads.fork`). */
  forkedFrom?: ForkOrigin;
  /** The thread whose child it is (AGT-420), and whether windows may only show it (AGT-421); its depth follows. */
  parent?: { threadId: string; readOnly: boolean };
  /**
   * Its tool list (AGT-500), checked by the caller; absent for every tool. A child gets the tools of this list its
   * parent has, or its parent's list without one (AGT-504).
   */
  tools?: string[];
  /** A disposable thread (DMN-1400), deleted once its run settled and nothing waits for it. */
  ephemeral?: boolean;
}

/** What `threads.update` may change of a thread. */
export type ThreadPatch = Partial<
  Pick<ThreadRow, "title" | "titleSource" | "updatedAt" | "archivedAt" | "interruptedAt" | "position">
>;

/** How a thread stopped: `thread.stop`, `thread.stop` with `cascade`, or removed. */
export type ThreadStop = "stop" | "cascade" | "remove";

/** Every thread of a known workspace. */
export interface ThreadRegistry {
  get(id: string): ThreadRuntime | undefined;
  /** The thread; `not_found` when there is none. */
  require(id: string): ThreadRuntime;
  /** Oldest first. */
  list(): ThreadRuntime[];
  /** Stored threads still awaiting a user-declared workspace, not deleted threads. */
  unboundIds(): ReadonlySet<string>;
  /** At install with the current threads, then with each batch restored by user declarations before publication. */
  onRestore(listener: (threads: readonly ThreadRuntime[]) => void): void;
  /** At install, recover interruption marks even for stored threads awaiting a user-declared workspace. */
  recoverInterruptions(recover: (id: string, interruptedAt: number | null) => number | null): void;
  /** Stores a thread in an existing workspace (`not_found` otherwise), publishes it and its workspace. */
  create(thread: NewThread): ThreadRuntime;
  /** Stops its host, deletes it, publishes its removal and its workspace; `onStopped` listeners hear it. */
  remove(id: string): void;
  /**
   * Stops the thread's host (`thread.stop`) and, with `cascade`, the threads it spawned (`createdBy` that thread),
   * transitively; answers their ids, the thread first. `onStopped` listeners hear each, running or not. `caller` is
   * the thread whose agent asks for it: its own host stops only once its turn settled (DMN-1078), so the call's answer
   * reaches the agent; its listeners hear it then.
   */
  stop(id: string, cascade: boolean, caller?: string): string[];
  /**
   * Calls `listener` with each thread `stop` stopped or `remove` removed, and how: `stop`, `cascade` (a `stop` with
   * `cascade`, the thread first included) or `remove`; returns the function that stops it.
   */
  onStopped(listener: (thread: ThreadRuntime, how: ThreadStop) => void): () => void;
  /** Adds `part` to every thread's summary (a feature's own fields, e.g. its approval mode). */
  extend(part: (thread: ThreadRuntime) => Partial<ThreadSummary>): void;
  /** Adds `part` to the init data of every thread's host, read at each start (a child's agent kind, AGT-422). */
  extendInit(part: (thread: ThreadRuntime) => Partial<ThreadInit>): void;
  /** Publishes the thread's summary again (`thread_upserted`), after a change of an `extend` part. */
  publish(id: string): void;
  /**
   * Changes the thread's title, its source, last use, archive, interruption or place among its workspace's threads:
   * stored and published (`thread_upserted`; its workspace too when the place changed).
   */
  update(id: string, patch: ThreadPatch): ThreadRuntime;
  /**
   * Moves the thread to another workspace at `position`: its host stops (its next start runs there), its topic and
   * session stay; stored and published with both workspaces. Siblings' places are the caller's (`update`).
   */
  move(id: string, workspaceId: string, position: number): ThreadRuntime;
  /**
   * Calls `listener` with every event pushed to any thread's topic; returns the function that stops it. For features
   * that watch every thread; a follower of one thread uses `onThreadEvent`, which costs nothing for the others.
   */
  onEvent(listener: (thread: ThreadRuntime, event: ThreadEvent) => void): () => void;
  /** Calls `listener` with every event pushed to thread `threadId`'s topic only; returns the function that stops it. */
  onThreadEvent(threadId: string, listener: (event: ThreadEvent, thread: ThreadRuntime) => void): () => void;
}

/** Every workspace. */
export interface WorkspaceRegistry {
  get(id: string): WorkspaceRuntime | undefined;
  /** The workspace; `not_found` when there is none. */
  require(id: string): WorkspaceRuntime;
  /** In the left column's order. */
  list(): WorkspaceRuntime[];
  /**
   * Adds the folder at `path` (an existing directory) as a workspace, last, named `name` (`conflict` when taken) or
   * after its folder (made unique); a known one is returned as it is, a removed one comes back. Starts its host.
   */
  create(path: string, name?: string): WorkspaceRuntime;
  /**
   * Forgets it for good (also across restarts, even under the workspaces root, unless the command line names it
   * again): `onRemoved` listeners hear it once its host stopped, then it leaves the index with its threads (which
   * stay stored). Its folder is never touched.
   */
  remove(id: string): void;
  /** Renames it: `bad_request` for an empty name, `conflict` when another workspace has it. */
  rename(id: string, name: string): WorkspaceRuntime;
  /** Puts it just before `beforeId`, or last, numbering every workspace again from 0 (DMN-281). */
  reorder(id: string, beforeId?: string): void;
  /** Scans its top-level folders again, publishing it when they changed. */
  rescan(id: string): WorkspaceRuntime;
  /** The protocol's view, with its threads and every `extend` part. */
  dto(workspace: WorkspaceRuntime): Workspace;
  /** Adds a part to every workspace's `dto` (e.g. its `jobs`), merged in registration order. */
  extend(part: (workspace: WorkspaceRuntime) => Partial<Workspace>): void;
  /** Publishes the workspace again (`workspace_upserted`), after a change of an `extend` part. */
  publish(id: string): void;
  /** Calls `method` of the workspace's host (`WorkspaceMethods`), started first when needed; `not_found` without it. */
  call(id: string, method: string, params: unknown, deadlineMs?: number): Promise<unknown>;
  /** Calls `listener` with every notice of every workspace host; returns the function that stops it. */
  onNotice(listener: (workspace: WorkspaceRuntime, name: string, payload: unknown) => void): () => void;
  /** Called when a native workspace joins the registry, including late user declarations. */
  onAdded(listener: (workspace: WorkspaceRuntime) => void): () => void;
  /** Calls `listener` when `remove` forgets a workspace, after its host stopped; returns the function that stops it. */
  onRemoved(listener: (workspace: WorkspaceRuntime) => void): () => void;
  /**
   * Calls `listener` when a workspace's host went away by itself (crash, missed deadline or heartbeat), before its
   * supervisor starts it again: its calls in flight and the job runs it executed ended with it.
   */
  onHostExited(listener: (workspace: WorkspaceRuntime) => void): () => void;
  /**
   * Calls `listener` each time a workspace's host started (its init files loaded, its registry what they declare);
   * returns the function that stops it.
   */
  onHostStarted(listener: (workspace: WorkspaceRuntime) => void): () => void;
}

/** The user host (DMN-1272): the user's init file loaded alone, for what it declares daemon-wide. */
export interface UserHost {
  /** What the user's init file declares now (its host's last `workspace.registry`); empty while it is down or absent. */
  readonly registry: Registry;
  /**
   * Resolves once its host started, or failed to for good (its supervisor gave up) or was stopped: before, `registry`
   * may still be empty. A failed start the supervisor retries is waited through.
   */
  ready(): Promise<void>;
  /** Loads the user's init file again (`workspaces.reload_init`); `undefined` without one. */
  reload(): Promise<WorkspaceReady | undefined>;
  /** Calls `listener` after every change of `registry`; returns the function that stops it. */
  onChange(listener: (registry: Registry) => void): () => void;
  /** Sends a notice (`HostNotices`) to its host: at once when it runs, else once it started; never without one. */
  notify(name: string, payload: unknown): void;
  /**
   * Calls `method`, a method the user's init file defines (`user.call`), as `caller`, once the host runs; `not_found`
   * when it defines none of that name (or there is no user init file), host failures `internal`.
   */
  call(method: string, params: unknown, caller: MethodCaller): Promise<unknown>;
  /** Calls a private host method, not exposed by user.call. */
  callHost(method: string, params: unknown): Promise<unknown>;
  /** Calls `listener` when the host went away (it starts again from scratch); returns the function that stops it. */
  onExited(listener: () => void): () => void;
}

/** Which plugin host called the kernel. */
export type HostOrigin = { kind: "user" } | { kind: "workspace"; workspace: WorkspaceRuntime };

/** Answers one call of a plugin host to the kernel; what it throws is the call's error. */
export type HostHandler = (from: HostOrigin, params: unknown) => unknown;

/** What answers the plugin hosts' calls to the kernel (`KernelMethodsForHosts`). */
export interface HostHandlers {
  /** Answers `method` for every plugin host, the running ones included; throws when taken. */
  handle(method: string, handler: HostHandler): void;
  /** A plugin host's call of `method` (one of `KernelMethodsForHosts`): its handler's answer; `not_found` without one. */
  answer(method: string, from: HostOrigin, params: unknown): unknown;
}

/** Where the daemon keeps things. */
export interface KernelPaths {
  dataDir: string;
  /** The workspaces root: every visible directory in it is a workspace; `undefined` without one. */
  home: string | undefined;
  /** The user's init file, loaded in every workspace host and alone in the user host; `undefined` without one. */
  userInit: string | undefined;
  /** The user's config folder (`theme.css`, `init.ts`); `undefined` without one (the user theme lives in memory). */
  configDir: string | undefined;
}

/** Answers an HTTP request of a route; `rest` is the path after `prefix/` (`""` for the prefix itself). */
export type HttpHandler = (request: Request, rest: string) => Response | Promise<Response>;

/** HTTP routes of features. */
export interface HttpRoutes {
  /** `/widgets/<key>`: where windows load widget modules (DMN-972); the key is secret and new at every start. */
  readonly widgetBase: string;
  /** `/files/<key>`: where windows load raw workspace files (DMN-250); the key is secret and new at every start. */
  readonly fileBase: string;
  /** `/images/<key>`: where windows load the images of threads' topics (DMN-1697); secret and new at every start. */
  readonly imageBase: string;
  /** Serves `prefix` (`/path`, no trailing slash) and the paths under it; throws when it is taken or is `/api/ws`. */
  route(prefix: string, handler: HttpHandler): void;
}

/** What a feature module gets. */
export interface KernelContext {
  readonly methods: MethodRegistry;
  readonly topics: TopicRegistry;
  readonly windows: WindowRegistry;
  readonly store: FeatureStore;
  readonly index: IndexTopic;
  readonly threads: ThreadRegistry;
  readonly workspaces: WorkspaceRegistry;
  readonly user: UserHost;
  readonly hosts: HostHandlers;
  readonly telemetry: TelemetryHub;
  readonly http: HttpRoutes;
  readonly paths: KernelPaths;
  /** The options the daemon was started with. */
  readonly options: Readonly<DaemonOptions>;
  log(line: string): void;
  /**
   * `OMFP_URL` and `OMFP_TOKEN` for the commands of jobs and terminals (DMN-1411), once the daemon listens; none
   * before.
   */
  scriptEnv(): Record<string, string>;
  /**
   * Calls `listener` when the daemon stops, before its hosts stop; the store closes once every promise a listener
   * returned settled (a job's processes ending).
   */
  onStop(listener: () => void | Promise<void>): void;
}

/** A feature module. */
export interface Feature {
  /**
   * Every list of statements the feature gives `store.migrate`, by the name it gives there: the store compares them
   * with what it ran before it changes anything (DMN-1722).
   */
  readonly migrations?: Migrations;
  install(k: KernelContext): void;
}
