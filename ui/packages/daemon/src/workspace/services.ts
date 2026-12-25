/**
 * The services of a workspace host's root context (#396), as cordis `Service`s: each declaration belongs to the
 * calling plugin (through `ctx.effect`) and is undone when that plugin is disposed, or earlier through the function
 * the declaring method returns. Relative paths resolve from the declaring init file's folder (the workspace folder
 * for an eval or the host). Declared values cross to the kernel in the `Registry`, so they are checked and copied
 * when declared: a value that is not plain data fails the declaring plugin rather than the host. `ctx.dataDir` is the
 * calling plugin's own folder (`pluginDataDir`); `agent/call`, `window/closed`, `thread/stopped` and `daemon/stopping`
 * events come from the kernel (`HostNotices`, `WorkspaceMethods.stopping`), and so do the events of the threads
 * `ctx.threads.follow` follows. `ctx.auth` exists in the user host only.
 */

import { mkdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { type ThreadEvent, type ThreadUpdate, updateOf } from "@omfp/core";
import type {
  JobDefinition,
  JobPrompt,
  JobTrigger,
  KeymapMode,
  MethodName,
  MissedPolicy,
  ParamsOf,
  PromptThread,
  RestartPolicy,
  ResultOf,
} from "@omfp/protocol";
import { type Context, type Fiber, Service } from "cordis";
import type { TSchema } from "typebox";
import {
  type AgentCall,
  type AgentsContext,
  type FollowedThread,
  type HostLifecycle,
  KernelMethodsForHosts,
  type ThreadEventOf,
  type ToolCall,
  type ToolDecision,
  type ViewSpec,
  type VoiceLogTurn,
} from "../contracts.ts";
import { RpcFailure } from "../rpc.ts";
import { voiceLogTurns } from "../voice-log.ts";
import { checkModelProvider, type ModelProviderDefinition } from "./model-providers.ts";
import { checkModus, type ModusSpec } from "./modi.ts";
import { type AgentReader, type AgentReaderDefinition, checkReader } from "./readers.ts";
import {
  AGENTS_KEY,
  type Declarations,
  type Job,
  type JobRunFunction,
  type MethodHandler,
  type Origin,
  type Origins,
  type Stacks,
} from "./registry.ts";
import { currentJobCallSignal } from "./runs.ts";
import { checkSearchProvider, type SearchProvider, type SearchProviderDefinition } from "./search-providers.ts";
import { checkSettings, type DeclaredSettings, type SettingsDeclaration } from "./settings.ts";
import { type AgentToolDefinition, declaredTool } from "./tools.ts";
import { type AgentUri, type AgentUriDefinition, checkUri } from "./uris.ts";
import type { VcsProvider } from "./vcs.ts";

declare module "cordis" {
  interface Context {
    /** Methods windows call: through `workspace.call` in a workspace host, through `user.call` in the user host. */
    methods: MethodsService;
    /** Views windows on the workspace can show. */
    views: ViewsService;
    /** Window-side widget modules, by name. */
    widgets: WidgetsService;
    /** Key bindings of windows on the workspace. */
    keys: KeysService;
    /** Version control providers for files in this host. */
    vcs: VcsService;
    /** Declared jobs. */
    jobs: JobsService;
    /** Modules every window on the workspace loads. */
    window: WindowService;
    /** The agents' context. */
    agents: AgentsService;
    /** The shell's slots. */
    shell: ShellService;
    /** MCP servers the workspace's threads and widgets reach. */
    mcp: McpService;
    /** The workspace this host serves; none in the user host. */
    omfp: OmfpService;
    /** Calls a protocol method of the daemon with the workspace (the user, in the user host) as principal. */
    call: CallFunction;
    /** Follows threads and signals the windows showing one. */
    threads: ThreadsService;
    /** The access tokens of pi's providers; the user host only. */
    auth: AuthService;
    /** Declares chat-model providers from the user's init file. */
    models: ModelsService;
    /** Ways of working a window switches between (D-42). */
    modi: ModiService;
    /** Declares settings (DMN-1203). */
    settings: SettingsFunction;
    /**
     * The calling plugin's own folder for its data (`<pluginsDir>/<plugin name>`; per workspace in a workspace host),
     * made on first use and never emptied.
     */
    dataDir: string;
  }

  interface Events {
    /**
     * Asked before an agent's tool call, in registration order (the user's init file before the workspace's): the
     * first hook that returns a decision wins; with none, the call runs.
     */
    "tool/before"(call: ToolCall): ToolDecision | undefined | Promise<ToolDecision | undefined>;
    /**
     * After an agent's call of a protocol method settled: in the user host every agent's, in a workspace host its own
     * agents'. Told, never waited for: the call answered already.
     */
    "agent/call"(call: AgentCall): void;
    /** A window's connection closed (`windowId`: its `system.hello` connection number, a method's `caller.window`). */
    "window/closed"(windowId: number): void;
    /**
     * A thread was stopped (`thread.stop`), archived or deleted: in the user host every thread's, in a workspace host
     * its own threads'.
     */
    "thread/stopped"(threadId: string): void;
    /**
     * The daemon is stopping: the host is terminated once every listener settled, or after a few seconds. The
     * listeners run all at once.
     */
    "daemon/stopping"(): void | Promise<void>;
  }
}

/** What the services share: where declarations go and whose they are. */
export interface Registrar {
  declarations: Declarations;
  origins: Origins;
}

/** A service whose methods declare something on behalf of the calling plugin. */
abstract class DeclaringService extends Service {
  constructor(
    ctx: Context,
    name: string,
    protected readonly registrar: Registrar,
  ) {
    super(ctx, name);
  }

  /** The calling plugin's origin. */
  protected origin(): Origin {
    return this.registrar.origins.of(this.ctx);
  }

  /** Declares `value` under `key` in `stacks` until the calling plugin is disposed. */
  protected record<T>(stacks: Stacks<T>, key: string, value: T, label: string, origin = this.origin()) {
    return this.ctx.effect(() => stacks.add(key, value, origin.label), label);
  }
}

/** `ctx.methods`. */
export class MethodsService extends DeclaringService {
  constructor(ctx: Context, registrar: Registrar) {
    super(ctx, "methods", registrar);
  }

  /**
   * Defines `name`: `params` is whatever the caller sent, unchecked; the handler's result (or its promise's) must
   * survive a structured clone.
   */
  define<P = unknown>(name: string, handler: MethodHandler<P>): () => Promise<void> {
    if (typeof handler !== "function") throw new TypeError(`methods.define(${name}): the handler is not a function`);
    return this.record(this.registrar.declarations.methods, name, handler, `methods.define(${name})`);
  }
}

/** `ctx.vcs` (DMN-1470). */
export class VcsService extends DeclaringService {
  constructor(ctx: Context, registrar: Registrar) {
    super(ctx, "vcs", registrar);
  }

  /** Registers a provider until the declaring plugin is disposed or the returned function is called. */
  define(name: string, provider: VcsProvider): () => Promise<void> {
    if (typeof name !== "string" || name.trim() === "") throw new TypeError("vcs.define: expected a provider name");
    if (
      typeof provider?.root !== "function" ||
      typeof provider.files !== "function" ||
      typeof provider.base !== "function"
    ) {
      throw new TypeError(`vcs.define(${name}): expected root, files and base functions`);
    }
    const { marker } = provider;
    if (
      marker !== undefined &&
      (typeof marker !== "string" || marker === "" || marker.includes("/") || marker === "." || marker === "..")
    ) {
      throw new TypeError(`vcs.define(${name}): marker must be an entry name`);
    }
    return this.record(this.registrar.declarations.vcs, name, provider, `vcs.define(${name})`);
  }
}

/** `ctx.views`. */
export class ViewsService extends DeclaringService {
  constructor(ctx: Context, registrar: Registrar) {
    super(ctx, "views", registrar);
  }

  /** Defines view `id` (`views.json`'s shape: `{ title, layout }`); windows check the layout when they show it. */
  define(id: string, spec: ViewSpec): () => Promise<void> {
    const copy = plain(spec, `views.define(${id})`);
    if (typeof copy.title !== "string" || !(typeof copy.layout === "string" || Array.isArray(copy.layout))) {
      throw new TypeError(`views.define(${id}): expected { title: string, layout }`);
    }
    return this.record(this.registrar.declarations.views, id, copy, `views.define(${id})`);
  }
}

/** `ctx.widgets`. */
export class WidgetsService extends DeclaringService {
  constructor(ctx: Context, registrar: Registrar) {
    super(ctx, "widgets", registrar);
  }

  /** Defines widget `name` as the window-side module at `path`. */
  define(name: string, path: string): () => Promise<void> {
    const origin = this.origin();
    const file = resolve(origin.dir, path);
    return this.record(this.registrar.declarations.widgets, name, file, `widgets.define(${name})`, origin);
  }
}

/** `ctx.keys`. */
export class KeysService extends DeclaringService {
  constructor(ctx: Context, registrar: Registrar) {
    super(ctx, "keys", registrar);
  }

  /** Binds `keys` (e.g. `spc g r`) to `command` with `args` in normal mode; command `""` removes a binding. */
  bind(keys: string, command: string, ...args: string[]): () => Promise<void> {
    return this.bindIn("normal", keys, command, ...args);
  }

  /** Binds `keys` to `command` with `args` in `mode`. */
  bindIn(mode: KeymapMode, keys: string, command: string, ...args: string[]): () => Promise<void> {
    if (typeof keys !== "string" || typeof command !== "string" || !args.every((arg) => typeof arg === "string")) {
      throw new TypeError(`keys.bind(${String(keys)}): keys, command and args are strings`);
    }
    const binding = { keys, command, mode, ...(args.length > 0 ? { args } : {}) };
    return this.record(this.registrar.declarations.keys, `${mode} ${keys}`, binding, `keys.bind(${keys})`);
  }
}

/** What `ctx.jobs.define` takes: one of `command`, `prompt` and `run`, and `JobDefinition`'s other fields. */
export interface JobSpec {
  /** `sh -c` command, run by the kernel. */
  command?: string;
  /** The prompt a prompt job sends; `thread` defaults to `new`. */
  prompt?: Omit<JobPrompt, "thread"> & { thread?: PromptThread };
  /** Code run by the workspace host (`workspace.job_run`). */
  run?: JobRunFunction;
  /** Folder of a command run, relative to the workspace folder. */
  cwd?: string;
  description?: string;
  /** Default `true`. */
  enabled?: boolean;
  /** Default `skip`. */
  missed?: MissedPolicy;
  /** Default `on-failure`. */
  restart?: RestartPolicy;
  /** The cron expression of a `schedule` job. */
  schedule?: string;
  /** Default `schedule` with a `schedule`, else `manual`. */
  trigger?: JobTrigger;
}

/** `ctx.jobs`. */
export class JobsService extends DeclaringService {
  constructor(ctx: Context, registrar: Registrar) {
    super(ctx, "jobs", registrar);
  }

  /** Declares job `name`; the daemon reconciles its runs against the published registry. */
  define(name: string, spec: JobSpec): () => Promise<void> {
    const kinds = [spec.command, spec.prompt, spec.run].filter((kind) => kind !== undefined).length;
    if (kinds !== 1) throw new TypeError(`jobs.define(${name}): give exactly one of command, prompt and run`);
    if (spec.run !== undefined && typeof spec.run !== "function") {
      throw new TypeError(`jobs.define(${name}): run is not a function`);
    }
    if (spec.prompt?.ephemeral === true && spec.prompt.thread === "reuse") {
      throw new TypeError(`jobs.define(${name}): a reused thread cannot be ephemeral`);
    }
    const trigger = spec.trigger ?? (spec.schedule === undefined ? "manual" : "schedule");
    if (trigger === "schedule" && spec.schedule === undefined) {
      throw new TypeError(`jobs.define(${name}): a schedule job needs a schedule`);
    }
    const definition: JobDefinition = plain(
      {
        command: spec.command ?? null,
        cwd: spec.cwd ?? null,
        description: spec.description ?? null,
        enabled: spec.enabled ?? true,
        missed: spec.missed ?? "skip",
        prompt: spec.prompt === undefined ? null : { ...spec.prompt, thread: spec.prompt.thread ?? "new" },
        restart: spec.restart ?? "on-failure",
        schedule: spec.schedule ?? null,
        trigger,
      },
      `jobs.define(${name})`,
    );
    const job: Job = {
      definition,
      run: spec.run,
      // Compare source, not function identity (a reload recreates functions). Captured values aren't comparable.
      ...(spec.run === undefined ? {} : { runHash: Bun.hash(Function.prototype.toString.call(spec.run)).toString(16) }),
    };
    return this.record(this.registrar.declarations.jobs, name, job, `jobs.define(${name})`);
  }
}

/** `ctx.window`. */
export class WindowService extends DeclaringService {
  constructor(ctx: Context, registrar: Registrar) {
    super(ctx, "window", registrar);
  }

  /** Has every window on the workspace load the module at `path` (commands, menus, renderers). */
  load(path: string): () => Promise<void> {
    const origin = this.origin();
    const file = resolve(origin.dir, path);
    return this.record(this.registrar.declarations.windowModules, file, file, `window.load(${path})`, origin);
  }
}

/** `ctx.agents`. */
export class AgentsService extends DeclaringService {
  constructor(ctx: Context, registrar: Registrar) {
    super(ctx, "agents", registrar);
  }

  /** Sets the agents' context; a later unnamed declaration replaces it while it lives. */
  context(context: AgentsContext): () => Promise<void>;
  /** Adds a named prompt before the unnamed context, shadowing an earlier prompt of the same name (AGT-511). */
  context(context: { prompt: string; agentsFiles?: never }, name: string): () => Promise<void>;
  context(context: AgentsContext, name?: string): () => Promise<void> {
    const origin = this.origin();
    const { agentsFiles, prompt } = context;
    if (name !== undefined) {
      if (typeof name !== "string" || name.trim() === "") {
        throw new TypeError("agents.context: name must be a non-empty string");
      }
      if (agentsFiles !== undefined || typeof prompt !== "string") {
        throw new TypeError("agents.context: a named context requires a prompt string and does not take agentsFiles");
      }
      return this.record(this.registrar.declarations.agentPrompts, name.trim(), prompt, "agents.context", origin);
    }
    if (
      !(agentsFiles === undefined || agentsFiles === "self" || Array.isArray(agentsFiles)) ||
      (prompt !== undefined && typeof prompt !== "string")
    ) {
      throw new TypeError(`agents.context: expected { agentsFiles?: "self" | string[], prompt?: string }`);
    }
    const value: AgentsContext = {
      ...(agentsFiles === undefined
        ? {}
        : {
            agentsFiles: Array.isArray(agentsFiles)
              ? agentsFiles.map((file) => resolve(origin.dir, file))
              : agentsFiles,
          }),
      ...(prompt === undefined ? {} : { prompt }),
    };
    return this.record(this.registrar.declarations.agents, AGENTS_KEY, value, "agents.context", origin);
  }

  /**
   * Gives the workspace's agents a tool run by `definition.run` in this host (`AgentToolDefinition`). Threads read
   * the workspace's tools when their session starts; disposing the declaration aborts its running calls.
   */
  tool<T extends TSchema>(definition: AgentToolDefinition<T>): () => Promise<void> {
    const tool = declaredTool(definition);
    const { declared } = tool;
    const origin = this.origin();
    return this.ctx.effect(() => {
      const remove = this.registrar.declarations.tools.add(declared.name, tool, origin.label);
      return () => {
        remove();
        for (const controller of tool.runs) controller.abort();
      };
    }, `agents.tool(${declared.name})`);
  }

  /** Adds a fallback engine for the built-in `web_search`; disposing it aborts its running searches. */
  searchProvider(name: string, definition: SearchProviderDefinition): () => Promise<void> {
    const declared = checkSearchProvider(name, definition);
    const provider: SearchProvider = { declared, definition, runs: new Set() };
    const origin = this.origin();
    return this.ctx.effect(() => {
      const remove = this.registrar.declarations.searchProviders.add(name, provider, origin.label);
      return () => {
        remove();
        for (const controller of provider.runs) controller.abort();
      };
    }, `agents.searchProvider(${name})`);
  }

  /**
   * Gives the workspace's agents the URI scheme `scheme` (`https`, `pr`): their `read` of a `<scheme>://…` path runs
   * `definition.read` in this host, the bare `<scheme>://` its `list` when it has one (`AgentUriDefinition`). Reads
   * are free (no approval) and paged by lines like `omfp://`; disposing the declaration aborts its running reads.
   */
  uri(scheme: string, definition: AgentUriDefinition): () => Promise<void> {
    const declared = checkUri(scheme, definition);
    const uri: AgentUri = { declared, definition, reads: new Set() };
    const origin = this.origin();
    return this.ctx.effect(() => {
      const remove = this.registrar.declarations.uris.add(declared.scheme, uri, origin.label);
      return () => {
        remove();
        for (const controller of uri.reads) controller.abort();
      };
    }, `agents.uri(${declared.scheme})`);
  }

  /**
   * Gives the workspace's agents a file reader (`AgentReaderDefinition`): their `read` of a local file whose name
   * ends with one of `definition.extensions`, optionally followed by `:<selector>`, runs `definition.read` in this
   * host (`read` with `raw: true` reads the file as pi does). Reads are free (no approval), cut and cancelled like a
   * declared scheme's; disposing the declaration aborts its running reads.
   */
  reader(definition: AgentReaderDefinition): () => Promise<void> {
    const declared = checkReader(definition);
    const reader: AgentReader = { declared, definition, reads: new Set() };
    const origin = this.origin();
    return this.ctx.effect(() => {
      const remove = this.registrar.declarations.readers.add(declared.name, reader, origin.label);
      return () => {
        remove();
        for (const controller of reader.reads) controller.abort();
      };
    }, `agents.reader(${declared.name})`);
  }
}

/** `ctx.shell`. */
export class ShellService extends DeclaringService {
  constructor(ctx: Context, registrar: Registrar) {
    super(ctx, "shell", registrar);
  }

  /** Fills slot `name` (`left`, `main`, …) with a widget name (`omfp:threads`) or a module path (`./ui/left.tsx`). */
  slot(name: string, ref: string): () => Promise<void> {
    const origin = this.origin();
    const value = isPath(ref) ? resolve(origin.dir, ref) : ref;
    return this.record(this.registrar.declarations.slots, name, value, `shell.slot(${name})`, origin);
  }
}

/** `ctx.mcp`. */
export class McpService extends DeclaringService {
  constructor(ctx: Context, registrar: Registrar) {
    super(ctx, "mcp", registrar);
  }

  /**
   * Declares MCP server `name` with an `mcpServers` entry: `{ command, args?, env?, cwd? }` (stdio) or
   * `{ url, headers? }` (Streamable HTTP), plus `enabled`, `timeout`, `exposure`, … . A relative `cwd` resolves from
   * the declaring file's folder; a server of the same name in a config file wins.
   */
  define(name: string, config: Record<string, unknown>): () => Promise<void> {
    const label = `mcp.define(${name})`;
    const copy = plain(config, label);
    if (
      typeof copy !== "object" ||
      copy === null ||
      !(typeof copy.command === "string" || typeof copy.url === "string")
    ) {
      throw new TypeError(`${label}: expected { command: string, … } or { url: string, … }`);
    }
    const origin = this.origin();
    const value = typeof copy.cwd === "string" ? { ...copy, cwd: resolve(origin.dir, copy.cwd) } : copy;
    return this.record(this.registrar.declarations.mcp, name, value, label, origin);
  }
}

/**
 * `ctx.settings(settings)`: declares settings (DMN-1203) — `{ ui?, daemon?, agents?, threads?, telemetry? }`, the
 * protocol's `Settings` values and `telemetry` (DMN-1261); key bindings are `ctx.keys.bind`'s — merged with the other
 * declarations in declaration order (the user's init file first), until the calling plugin is disposed or the returned
 * function runs. `ui`, `daemon`, `threads` and `telemetry` are daemon-wide: the user host's declarations count
 * (DMN-1272), and anything but the user's init file declaring them throws. A wrong key or value throws naming it.
 */
export type SettingsFunction = (settings: SettingsDeclaration) => () => Promise<void>;

/** The service behind `ctx.settings`: callable, so the declaration knows its calling plugin. */
export class SettingsService extends DeclaringService {
  /** Each declaration is a key of its own: they merge, none replaces another. */
  private readonly declared = { count: 0 };

  constructor(
    ctx: Context,
    registrar: Registrar,
    /** Whether a declaration of `origin` (its label) may set the daemon-wide `ui`, `daemon`, `threads`, `telemetry`. */
    private readonly daemonWide: (origin: string) => boolean,
  ) {
    super(ctx, "settings", registrar);
  }

  [Service.invoke](settings: SettingsDeclaration): () => Promise<void> {
    let checked: DeclaredSettings;
    try {
      checked = checkSettings(settings);
    } catch (error) {
      throw new TypeError(`settings: ${error instanceof Error ? error.message : String(error)}`);
    }
    const origin = this.origin();
    const daemonWide =
      checked.ui !== undefined ||
      checked.daemon !== undefined ||
      checked.threads !== undefined ||
      checked.telemetry !== undefined;
    if (daemonWide && !this.daemonWide(origin.label)) {
      throw new TypeError(
        "settings: `ui`, `daemon`, `threads` and `telemetry` apply to the whole daemon: declare them in the user's init.ts",
      );
    }
    const key = `#${++this.declared.count}`;
    return this.record(this.registrar.declarations.settings, key, checked, "settings", origin);
  }
}

/** `ctx.modi`: ways of working, daemon-wide (D-42). */
export class ModiService extends DeclaringService {
  constructor(
    ctx: Context,
    registrar: Registrar,
    private readonly daemonWide: (origin: string) => boolean,
    private readonly userHost: boolean,
  ) {
    super(ctx, "modi", registrar);
  }

  /** Defines modus `id` until the declaring plugin is disposed or the returned function is called. */
  define(id: string, spec: ModusSpec): () => Promise<void> {
    const origin = this.origin();
    if (!this.daemonWide(origin.label)) {
      throw new TypeError(
        `modi.define(${id}): a modus is the same in every workspace, declare it in the user's init.ts. A workspace's own views are ctx.views.define's`,
      );
    }
    const checked = checkModus(id, plain(spec, `modi.define(${id})`));
    // The user's init file also runs in every workspace host, where nothing reads them.
    if (!this.userHost) return async () => {};
    return this.record(this.registrar.declarations.modi, id, checked, `modi.define(${id})`, origin);
  }
}

/** `ctx.models`: daemon-wide providers of OpenAI Chat Completions models. */
export class ModelsService extends DeclaringService {
  constructor(
    ctx: Context,
    registrar: Registrar,
    private readonly daemonWide: (origin: string) => boolean,
    private readonly userHost: boolean,
    private readonly enabled: boolean,
  ) {
    super(ctx, "models", registrar);
  }

  /** Defines a provider until the declaring plugin is disposed or the returned function is called. */
  defineProvider(id: string, definition: ModelProviderDefinition): () => Promise<void> {
    const origin = this.origin();
    if (!isAbsolute(origin.label) || !this.daemonWide(origin.label)) {
      throw new TypeError("models.defineProvider: declare model providers in the user's init.ts");
    }
    if (!this.enabled) return async () => {};
    const checked = checkModelProvider(id, definition);
    // The user's init also runs in workspace hosts, including the throwaway one used to check it.
    if (!this.userHost) return async () => {};
    return this.record(this.registrar.declarations.modelProviders, id, checked, `models.defineProvider(${id})`, origin);
  }
}

/** `ctx.omfp`: the workspace this host serves. */
export class OmfpService extends Service {
  constructor(
    ctx: Context,
    /** The workspace's id in the daemon. */
    readonly workspaceId: string,
    /** The workspace folder (absolute). */
    readonly path: string,
  ) {
    super(ctx, "omfp");
  }
}

/** Error code of a `ctx.call` its plugin can no longer make or receive: the plugin was disposed. */
export const DISPOSED = "disposed";

/** Sends one call to the kernel (`KernelMethodsForHosts`): the host's endpoint. */
export type HostKernel = (method: string, params: unknown) => Promise<unknown>;

/** Sends one protocol call to the kernel (the host's `kernel.call`). */
export type KernelCaller = (method: string, params: unknown) => Promise<unknown>;

/**
 * `ctx.call(method, params)`: runs a protocol method of the daemon with the workspace (the user, in the user host) as
 * principal and resolves with its result, or rejects with an `Error` whose `code` is the method's error code
 * (`unauthorized` for the methods that need a window's connection or are for agents only). A call made by a disposed
 * plugin rejects with `disposed`
 * without reaching the daemon, and so does a call still waiting when its plugin (or a plugin above it) starts being
 * disposed: the plugin's code after the `await` does not run against a plugin that is gone, and a plugin still
 * loading (an eval waiting on its call) can be disposed at once, since cordis waits for a loading plugin before it
 * undoes it. Calls made within a code job run instead follow the run's lifetime (DMN-1453). What the daemon did
 * stays done.
 */
export type CallFunction = <M extends MethodName>(method: M, params: ParamsOf<M>) => Promise<ResultOf<M>>;

/** The service behind `ctx.call`: a callable cordis service, so the call knows its calling plugin. */
export class CallService extends Service {
  private readonly waiting = new Set<{ fiber: Fiber; reject(error: Error): void; method: string }>();

  constructor(
    ctx: Context,
    private readonly kernel: KernelCaller,
  ) {
    super(ctx, "call");
    // cordis announces a fiber that starts being disposed (its `uid` cleared) before it waits for it to load.
    ctx.on("internal/plugin", () => {
      for (const call of this.waiting) {
        if (!disposing(call.fiber)) continue;
        this.waiting.delete(call);
        call.reject(disposedError(call.method));
      }
    });
  }

  [Service.invoke](method: string, params: unknown): Promise<unknown> {
    const job = currentJobCallSignal();
    if (job !== undefined) return this.callForJob(job, method, params);
    const fiber = this.ctx.fiber;
    if (disposing(fiber)) return Promise.reject(disposedError(method));
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const call = { fiber, reject, method };
    this.waiting.add(call);
    this.kernel(method, params)
      .finally(() => this.waiting.delete(call))
      .then(resolve, reject);
    return promise;
  }

  private async callForJob(signal: AbortSignal, method: string, params: unknown): Promise<unknown> {
    const ended = () => new RpcFailure("aborted", `ctx.call(${method}): the job run ended`);
    if (signal.aborted) throw ended();
    const { promise, reject } = Promise.withResolvers<never>();
    const abort = () => reject(ended());
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([this.kernel(method, params), promise]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
}

/** Whether `fiber` or a fiber above it is disposed or being disposed. */
function disposing(fiber: Fiber): boolean {
  for (let current = fiber; current.uid !== 0; current = current.parent.fiber) {
    if (current.uid === null) return true;
  }
  return false;
}

function disposedError(method: string): RpcFailure {
  return new RpcFailure(DISPOSED, `ctx.call(${method}): the calling plugin was disposed`);
}

/** What `ctx.threads.follow` resolves with: the thread when the follow started. */
export interface FollowedThreadHandle extends FollowedThread {
  /** Stops following; done anyway when the calling plugin is disposed. */
  stop(): Promise<void>;
}

/** `ctx.threads`. */
export class ThreadsService extends Service {
  private readonly follows = new Map<string, (event: ThreadEvent) => void>();
  private readonly counter = { count: 0 };

  constructor(
    ctx: Context,
    private readonly kernel: HostKernel,
  ) {
    super(ctx, "threads");
  }

  /**
   * Follows thread `threadId`: resolves with its state (`ThreadState`, as windows reduce it) and summary now, then
   * calls `listener` with each of its later events (`ThreadEvent`), until `stop` or until the calling plugin is
   * disposed; rejects `not_found` for an unknown thread. A workspace host follows its own workspace's threads only
   * (`unauthorized`).
   */
  follow(threadId: string, listener: (event: ThreadEvent) => void): Promise<FollowedThreadHandle>;
  follow(
    threadId: string,
    listener: (event: ThreadUpdate) => void,
    options: { readonly version: 2 },
  ): Promise<FollowedThreadHandle>;
  async follow(
    threadId: string,
    ...args: [(event: ThreadEvent) => void] | [(event: ThreadUpdate) => void, { readonly version: 2 }]
  ): Promise<FollowedThreadHandle> {
    if (args.length !== 1 && (args.length !== 2 || args[1]?.version !== 2))
      throw new TypeError("threads.follow supports the original events or version 2. No listener was installed.");
    const listener: (event: ThreadEvent) => void = args.length === 1 ? args[0] : (event) => args[0](updateOf(event));
    if (typeof args[0] !== "function") throw new TypeError(`threads.follow(${threadId}): the listener is no function`);
    const followId = `f${++this.counter.count}`;
    this.follows.set(followId, listener);
    const stop = this.ctx.effect(
      () => () => {
        if (this.follows.delete(followId)) {
          // Best effort: a kernel that cannot take it has dropped the follow already.
          this.kernel(KernelMethodsForHosts.unfollow, { followId }).catch(() => {});
        }
      },
      `threads.follow(${threadId})`,
    );
    try {
      const followed = (await this.kernel(KernelMethodsForHosts.follow, { followId, threadId })) as FollowedThread;
      return { ...followed, stop };
    } catch (error) {
      this.follows.delete(followId);
      await stop();
      throw error;
    }
  }

  /**
   * Sends `data` (plain JSON) as signal `name` to the windows following thread `threadId` now (a `signal` transient
   * frame, `onThreadSignal` in a window); nothing keeps it, so a window that comes later asks the plugin.
   */
  async signal(threadId: string, name: string, data: unknown): Promise<void> {
    const copy = plain(data, `threads.signal(${name})`);
    await this.kernel(KernelMethodsForHosts.signal, { threadId, name, data: copy ?? null });
  }

  /** Opens pi without prompting when a Live connection has succeeded; user host only (DMN-1669). */
  async prepareVoiceLog(threadId: string): Promise<void> {
    await this.kernel(KernelMethodsForHosts.prepareVoiceLog, { threadId });
  }

  /** Records a completed Live transcript without a prompt or model run; user host only (DMN-1669). */
  async recordVoiceLog(threadId: string, turns: readonly VoiceLogTurn[]): Promise<void> {
    await this.kernel(KernelMethodsForHosts.recordVoiceLog, { threadId, turns: voiceLogTurns(turns) });
  }

  /** Hands one event of a follow to its listener (`host.thread_event`); one that throws is logged. */
  deliver({ followId, event }: ThreadEventOf): void {
    const listener = this.follows.get(followId);
    try {
      listener?.(event);
    } catch (error) {
      console.warn(`a threads.follow listener failed: ${String(error)}`);
    }
  }
}

/** `ctx.auth`: the user host only. */
export class AuthService extends Service {
  constructor(
    ctx: Context,
    private readonly kernel: HostKernel,
    private readonly agentDir: string | undefined,
  ) {
    super(ctx, "auth");
  }

  /**
   * The current access token of pi's provider `providerId` (`openai-codex`, `anthropic`, …) from omfp's pi auth
   * store, an OAuth one refreshed first when it expired, as pi does; `undefined` without a credential.
   */
  async token(providerId: string): Promise<string | undefined> {
    if (typeof providerId !== "string" || providerId === "") throw new TypeError("auth.token: expected a provider id");
    const token = await this.kernel(KernelMethodsForHosts.authToken, { providerId });
    return typeof token === "string" ? token : undefined;
  }

  /** A cancellable hosted lookup using daemon auth, without opening or consulting a thread (DMN-1624). */
  async voiceSearch(query: string, signal: AbortSignal, onSources?: () => void): Promise<string> {
    const agentDir = this.agentDir;
    if (!agentDir)
      throw new Error("Voice search requires the Pi model runtime. No lookup started. Enable Pi to use voice search.");
    const { voiceSearch } = await import("../pi/features/web-search.ts");
    return voiceSearch(
      query,
      signal,
      async () => {
        const { createModelRuntime } = await import("../pi/models.ts");
        return createModelRuntime(agentDir);
      },
      onSources,
    );
  }
}

/**
 * Provides every service on `root`, and keeps `ctx.on("tool/before", …)` hooks as declarations. Without a `workspace`
 * (the user host) there is no `ctx.omfp`: a plugin that injects it waits, loading only in workspace hosts; with `auth`
 * (the user host) there is `ctx.auth`, so a plugin injecting it loads in the user host only. `ctx.call` runs through
 * `kernel`. `daemonWide` tells whether an origin may declare the daemon-wide settings. Answers the `ctx.threads`
 * service, which the host hands its follows' events.
 */
export function provideServices(
  root: Context,
  registrar: Registrar,
  {
    workspace,
    kernel,
    auth,
    models = true,
    daemonWide,
    pluginsDir,
  }: {
    workspace?: { workspaceId: string; path: string };
    /** The host's calls to the kernel. */
    kernel: HostKernel;
    /** Only the user host provides auth, with the daemon's pi credentials. */
    auth: false | { agentDir: string | undefined };
    models?: boolean;
    daemonWide: (origin: string) => boolean;
    /** The folder of the plugins' `ctx.dataDir`s. */
    pluginsDir: string;
  },
): ThreadsService {
  root.accessor("dataDir", {
    get(this: Context) {
      return pluginDataDir(this, pluginsDir, registrar.origins);
    },
  });
  new MethodsService(root, registrar);
  new VcsService(root, registrar);
  new ViewsService(root, registrar);
  new WidgetsService(root, registrar);
  new KeysService(root, registrar);
  new JobsService(root, registrar);
  new WindowService(root, registrar);
  new AgentsService(root, registrar);
  new ShellService(root, registrar);
  new McpService(root, registrar);
  new SettingsService(root, registrar, daemonWide);
  new ModiService(root, registrar, daemonWide, workspace === undefined);
  new ModelsService(root, registrar, daemonWide, workspace === undefined, models);
  new CallService(root, (method, params) => kernel(KernelMethodsForHosts.call, { method, params }));
  if (workspace !== undefined) new OmfpService(root, workspace.workspaceId, workspace.path);
  if (auth) new AuthService(root, kernel, auth.agentDir);
  let hooks = 0;
  root.on("internal/listener", function (name, listener) {
    if (name !== "tool/before") return;
    const origin = registrar.origins.of(this);
    const key = `#${++hooks}`;
    return this.effect(() => registrar.declarations.toolHooks.add(key, listener, origin.label), "tool/before");
  });
  return new ThreadsService(root, kernel);
}

/** A plugin name that is a folder name: letters, digits, `.`, `_` and `-`, not starting with `.`. */
const PLUGIN_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/**
 * `ctx.dataDir`: `<pluginsDir>/<name>` of the nearest named plugin (`{ name, apply }`) above `ctx`, made when missing.
 * An init file's or an eval's own code has no plugin name: it gets a `TypeError` saying to load a named plugin.
 */
export function pluginDataDir(ctx: Context, pluginsDir: string, origins: Origins): string {
  const name = origins.pluginName(ctx);
  if (name === undefined) {
    throw new TypeError("ctx.dataDir belongs to a named plugin: load one with ctx.plugin({ name, apply })");
  }
  if (!PLUGIN_NAME.test(name)) {
    throw new TypeError(`ctx.dataDir: plugin name ${JSON.stringify(name)} is no folder name (letters, digits, . _ -)`);
  }
  const dir = join(pluginsDir, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Logs the failures of the listeners of `event` told all at once. */
function warnFailures(event: string): (error: unknown) => void {
  return (error) => {
    const errors = error instanceof AggregateError ? error.errors : [error];
    for (const failure of errors) console.warn(`a ${event} listener failed: ${String(failure)}`);
  };
}

/** Tells the `agent/call` listeners under `root` about `call`, all at once; one that fails is logged, never waited for. */
export function emitAgentCall(root: Context, call: AgentCall): void {
  root.parallel("agent/call", call).catch(warnFailures("agent/call"));
}

/** Tells the `window/closed` or `thread/stopped` listeners, all at once; one that fails is logged, never waited for. */
export function emitLifecycle(root: Context, notice: HostLifecycle): void {
  const told =
    notice.event === "window/closed"
      ? root.parallel("window/closed", notice.windowId)
      : root.parallel("thread/stopped", notice.threadId);
  told.catch(warnFailures(notice.event));
}

/** Tells the `daemon/stopping` listeners, all at once, and resolves once they settled (`workspace.stopping`). */
export async function emitStopping(root: Context): Promise<null> {
  await root.parallel("daemon/stopping").catch(warnFailures("daemon/stopping"));
  return null;
}

/** A structured clone of `value`: it must be plain data to reach the kernel. */
function plain<T>(value: T, label: string): T {
  try {
    return structuredClone(value);
  } catch (error) {
    throw new TypeError(`${label}: not plain data (${error instanceof Error ? error.message : String(error)})`);
  }
}

function isPath(ref: string): boolean {
  return ref.startsWith("./") || ref.startsWith("../") || isAbsolute(ref);
}
