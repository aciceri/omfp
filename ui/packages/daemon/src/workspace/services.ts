/**
 * The services of a workspace host's root context (#396), as cordis `Service`s: each declaration belongs to the
 * calling plugin (through `ctx.effect`) and is undone when that plugin is disposed, or earlier through the function
 * the declaring method returns. Relative paths resolve from the declaring init file's folder (the workspace folder
 * for an eval or the host). Declared values cross to the kernel in the `Registry`, so they are checked and copied
 * when declared: a value that is not plain data fails the declaring plugin rather than the host.
 */

import { isAbsolute, resolve } from "node:path";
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
import type { AgentsContext, ToolCall, ToolDecision, ViewSpec } from "../contracts.ts";
import { RpcFailure } from "../rpc.ts";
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
import { checkSettings, type DeclaredSettings } from "./settings.ts";
import { type AgentTool, type AgentToolDefinition, checkTool } from "./tools.ts";

declare module "cordis" {
  interface Context {
    /** Methods callable through `workspace.call`. */
    methods: MethodsService;
    /** Views windows on the workspace can show. */
    views: ViewsService;
    /** Window-side widget modules, by name. */
    widgets: WidgetsService;
    /** Key bindings of windows on the workspace. */
    keys: KeysService;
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
    /** The workspace this host serves. */
    omfp: OmfpService;
    /** Calls a protocol method of the daemon with the workspace as principal. */
    call: CallFunction;
    /** Declares settings (DMN-1203). */
    settings: SettingsFunction;
  }

  interface Events {
    /**
     * Asked before an agent's tool call, in registration order (the user's init file before the workspace's): the
     * first hook that returns a decision wins; with none, the call runs.
     */
    "tool/before"(call: ToolCall): ToolDecision | undefined | Promise<ToolDecision | undefined>;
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

  /** Declares job `name`; disposing it aborts its running runs. */
  define(name: string, spec: JobSpec): () => Promise<void> {
    const kinds = [spec.command, spec.prompt, spec.run].filter((kind) => kind !== undefined).length;
    if (kinds !== 1) throw new TypeError(`jobs.define(${name}): give exactly one of command, prompt and run`);
    if (spec.run !== undefined && typeof spec.run !== "function") {
      throw new TypeError(`jobs.define(${name}): run is not a function`);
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
    const job: Job = { definition, run: spec.run, runs: new Set() };
    const origin = this.origin();
    return this.ctx.effect(() => {
      const remove = this.registrar.declarations.jobs.add(name, job, origin.label);
      return () => {
        remove();
        for (const controller of job.runs) controller.abort();
      };
    }, `jobs.define(${name})`);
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

  /** Sets the agents' context; a later one replaces it while it lives. */
  context(context: AgentsContext): () => Promise<void> {
    const origin = this.origin();
    const { agentsFiles, prompt } = context;
    if (
      !(agentsFiles === "top-level" || agentsFiles === "self" || Array.isArray(agentsFiles)) ||
      (prompt !== undefined && typeof prompt !== "string")
    ) {
      throw new TypeError(`agents.context: expected { agentsFiles: "top-level" | "self" | string[], prompt?: string }`);
    }
    const value: AgentsContext = {
      agentsFiles: Array.isArray(agentsFiles) ? agentsFiles.map((file) => resolve(origin.dir, file)) : agentsFiles,
      ...(prompt === undefined ? {} : { prompt }),
    };
    return this.record(this.registrar.declarations.agents, AGENTS_KEY, value, "agents.context", origin);
  }

  /**
   * Gives the workspace's agents a tool run by `definition.run` in this host (`AgentToolDefinition`). Threads read
   * the workspace's tools when their session starts; disposing the declaration aborts its running calls.
   */
  tool<T extends TSchema>(definition: AgentToolDefinition<T>): () => Promise<void> {
    const declared = checkTool(definition as AgentToolDefinition);
    const tool: AgentTool = { declared, run: definition.run as AgentTool["run"], runs: new Set() };
    const origin = this.origin();
    return this.ctx.effect(() => {
      const remove = this.registrar.declarations.tools.add(declared.name, tool, origin.label);
      return () => {
        remove();
        for (const controller of tool.runs) controller.abort();
      };
    }, `agents.tool(${declared.name})`);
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
 * `ctx.settings(settings)`: declares settings (DMN-1203) — `{ ui?, daemon?, agents? }`, the protocol's `Settings`
 * values; key bindings are `ctx.keys.bind`'s — merged with the other declarations in declaration order (the user's
 * init file first), until the calling plugin is disposed or the returned function runs. `ui` and `daemon` are
 * daemon-wide: the user host's declarations count (DMN-1205), and anything but the user's init file declaring them
 * throws. A wrong key or value throws naming it.
 */
export type SettingsFunction = (settings: DeclaredSettings) => () => Promise<void>;

/** The service behind `ctx.settings`: callable, so the declaration knows its calling plugin. */
export class SettingsService extends DeclaringService {
  /** Each declaration is a key of its own: they merge, none replaces another. */
  private readonly declared = { count: 0 };

  constructor(
    ctx: Context,
    registrar: Registrar,
    /** Whether a declaration of `origin` (its label) may set the daemon-wide `ui` and `daemon`. */
    private readonly daemonWide: (origin: string) => boolean,
  ) {
    super(ctx, "settings", registrar);
  }

  [Service.invoke](settings: DeclaredSettings): () => Promise<void> {
    let checked: DeclaredSettings;
    try {
      checked = checkSettings(settings);
    } catch (error) {
      throw new TypeError(`settings: ${error instanceof Error ? error.message : String(error)}`);
    }
    const origin = this.origin();
    if ((checked.ui !== undefined || checked.daemon !== undefined) && !this.daemonWide(origin.label)) {
      throw new TypeError("settings: `ui` and `daemon` apply to the whole daemon: declare them in the user's init.ts");
    }
    const key = `#${++this.declared.count}`;
    return this.record(this.registrar.declarations.settings, key, checked, "settings", origin);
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

/** Sends one protocol call to the kernel (the host's `kernel.call`). */
export type KernelCaller = (method: string, params: unknown) => Promise<unknown>;

/**
 * `ctx.call(method, params)`: runs a protocol method of the daemon with the workspace as principal and resolves with
 * its result, or rejects with an `Error` whose `code` is the method's error code (`unauthorized` for the methods
 * that need a window's connection or are for agents only). A call made by a disposed plugin rejects with `disposed`
 * without reaching the daemon, and so does a call still waiting when its plugin (or a plugin above it) starts being
 * disposed: the plugin's code after the `await` does not run against a plugin that is gone, and a plugin still
 * loading (an eval waiting on its call) can be disposed at once, since cordis waits for a loading plugin before it
 * undoes it. What the daemon did stays done.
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

/**
 * Provides every service on `root`, and keeps `ctx.on("tool/before", …)` hooks as declarations. Without a `workspace`
 * (the user host) there is no `ctx.omfp` nor `ctx.call`: a plugin that injects them waits, loading only in workspace
 * hosts. `daemonWide` tells whether an origin may declare the daemon-wide settings.
 */
export function provideServices(
  root: Context,
  registrar: Registrar,
  {
    workspace,
    daemonWide,
  }: {
    workspace?: { workspaceId: string; path: string; callKernel: KernelCaller };
    daemonWide: (origin: string) => boolean;
  },
): void {
  new MethodsService(root, registrar);
  new ViewsService(root, registrar);
  new WidgetsService(root, registrar);
  new KeysService(root, registrar);
  new JobsService(root, registrar);
  new WindowService(root, registrar);
  new AgentsService(root, registrar);
  new ShellService(root, registrar);
  new McpService(root, registrar);
  new SettingsService(root, registrar, daemonWide);
  if (workspace !== undefined) {
    new OmfpService(root, workspace.workspaceId, workspace.path);
    new CallService(root, workspace.callKernel);
  }
  let hooks = 0;
  root.on("internal/listener", function (name, listener) {
    if (name !== "tool/before") return;
    const origin = registrar.origins.of(this);
    const key = `#${++hooks}`;
    return this.effect(() => registrar.declarations.toolHooks.add(key, listener, origin.label), "tool/before");
  });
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
