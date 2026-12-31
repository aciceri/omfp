/**
 * What a workspace host defines (#396): its declarations (methods, views, widgets, keys, jobs, window modules, the
 * agents' context and tools, shell slots, `tool/before` hooks, MCP servers, settings and model providers) and the origin of every plugin
 * that can declare something (an init file, an eval). Declarations of one kind and key stack up: the latest live one
 * wins, and disposing it brings the previous one back (settings are each their own key, merged in declaration order).
 * Every change publishes the `Registry` once the current microtask settles, so the removals and additions of one load
 * reach the kernel as one notice when they run in one go, and an unchanged registry is never sent twice.
 */

import type { JobDefinition, WorkspaceBinding } from "@omfp/protocol";
import type { Context, Fiber } from "cordis";
import type {
  AgentsContext,
  DeclaredModelProvider,
  InitError,
  MethodCaller,
  PeerTarget,
  Registry,
  ToolCall,
  ToolDecision,
  ViewSpec,
} from "../contracts.ts";
import type { AgentReader } from "./readers.ts";
import type { SearchProvider } from "./search-providers.ts";
import type { DeclaredSettings } from "./settings.ts";
import type { AgentTool } from "./tools.ts";
import type { AgentUri } from "./uris.ts";
import type { VcsProvider } from "./vcs.ts";

/**
 * Answers `workspace.call` (a workspace host) or `user.call` (the user host) for one method; `params` comes from the
 * wire, unchecked; `caller` names the window that called, if one did.
 */
export type MethodHandler<P = unknown> = (params: P, caller: MethodCaller) => unknown;

/** A `tool/before` hook: a decision, or `undefined` to let the next hook decide. */
export type ToolHook = (call: ToolCall) => ToolDecision | undefined | Promise<ToolDecision | undefined>;

/** What a job's `run` function receives. */
export interface JobRunContext {
  /** Aborted by `workspace.job_stop`. Reloading the declaration alone does not abort the run. */
  signal: AbortSignal;
  /** Sends one line of output (`workspace.job_output`). */
  log(text: string): void;
}

/** A job's code, run by the host through `workspace.job_run`. */
export type JobRunFunction = (run: JobRunContext) => unknown;

/** A declared job: its definition and, for code jobs, the function and a fingerprint of its source. */
export interface Job {
  definition: JobDefinition;
  run: JobRunFunction | undefined;
  runHash?: string;
}

/** The origin of what the host itself declares, outside any init file or eval. */
export const HOST_ORIGIN = "host";

/** One declaration and where it comes from. */
export interface Declared<T> {
  value: T;
  origin: string;
}

/** The origin prefix of evals' declarations. */
const EVAL_ORIGIN = "eval:";

/** A declaration with its place in the host's declaration order. */
interface Placed<T> extends Declared<T> {
  /** Counts every declaration of every `Stacks` of the host, so it orders across a reload. */
  seq: number;
}

/** The next `Placed.seq`. */
let nextSeq = 0;

/** The declarations of one kind, by key. */
export class Stacks<T> {
  private readonly stacks = new Map<string, Placed<T>[]>();

  constructor(private readonly changed: () => void) {}

  /** Declares `key` on top of its earlier declarations; the returned function removes this declaration only. */
  add(key: string, value: T, origin: string): () => void {
    const declared: Placed<T> = { value, origin, seq: nextSeq++ };
    const stack = this.stacks.get(key);
    if (stack) stack.push(declared);
    else this.stacks.set(key, [declared]);
    this.changed();
    return () => {
      const current = this.stacks.get(key);
      const index = current?.indexOf(declared) ?? -1;
      if (!current || index < 0) return;
      current.splice(index, 1);
      if (current.length === 0) this.stacks.delete(key);
      this.changed();
    };
  }

  /** The live declaration of `key`. */
  get(key: string): Declared<T> | undefined {
    return this.stacks.get(key)?.at(-1);
  }

  /** The live declaration of every key, in the order the keys were first declared. */
  live(): [string, Declared<T>][] {
    return [...this.stacks].flatMap(([key, stack]) => {
      const live = stack.at(-1);
      return live ? [[key, live] as [string, Declared<T>]] : [];
    });
  }

  /** `live()` sorted by key. */
  sorted(): [string, Declared<T>][] {
    return this.live().sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /**
   * `live()` in declaration order (DMN-1280): each key where its earliest standing declaration of an init file or the
   * host was made, init files loading in order (the user's, then the workspace's) and afresh at each reload; a key only
   * evals declare comes after those, by its earliest eval declaration. A key declared again (another file, an eval)
   * so keeps its place, and an eval's key does not jump ahead of the init files' when they reload.
   */
  ordered(): [string, Declared<T>][] {
    const place = (stack: Placed<T>[]): [number, number] => {
      let best: [number, number] = [2, Number.POSITIVE_INFINITY];
      for (const { origin, seq } of stack) {
        const rank = origin.startsWith(EVAL_ORIGIN) ? 1 : 0;
        if (rank < best[0] || (rank === best[0] && seq < best[1])) best = [rank, seq];
      }
      return best;
    };
    return [...this.stacks]
      .filter(([, stack]) => stack.length > 0)
      .map(([key, stack]) => ({ key, stack, at: place(stack) }))
      .sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1])
      .flatMap(({ key, stack }) => {
        const live = stack.at(-1);
        return live ? [[key, { value: live.value, origin: live.origin }] as [string, Declared<T>]] : [];
      });
  }
}

/** Everything a workspace host declares now. */
export class Declarations {
  readonly methods: Stacks<MethodHandler<never>>;
  readonly views: Stacks<ViewSpec>;
  readonly widgets: Stacks<string>;
  readonly keys: Stacks<WorkspaceBinding>;
  readonly jobs: Stacks<Job>;
  readonly windowModules: Stacks<string>;
  readonly agents: Stacks<AgentsContext>;
  readonly agentPrompts: Stacks<string>;
  readonly slots: Stacks<string>;
  readonly toolHooks: Stacks<ToolHook>;
  readonly mcp: Stacks<Record<string, unknown>>;
  readonly tools: Stacks<AgentTool>;
  readonly searchProviders: Stacks<SearchProvider>;
  readonly uris: Stacks<AgentUri>;
  readonly readers: Stacks<AgentReader>;
  readonly settings: Stacks<DeclaredSettings>;
  readonly modelProviders: Stacks<DeclaredModelProvider>;
  readonly localWorkspaces: Stacks<string>;
  readonly peers: Stacks<PeerTarget>;
  readonly vcs: Stacks<VcsProvider>;
  private errors: InitError[] = [];
  private scheduled = false;
  private jobsBeforeReload: Registry["jobs"] | undefined;
  private reloadingImports = false;
  private sent: string | undefined;

  constructor(
    private readonly send: (registry: Registry) => void,
    private readonly sendPeers?: (peers: PeerTarget[]) => void,
  ) {
    const changed = () => this.changed();
    this.methods = new Stacks(changed);
    this.views = new Stacks(changed);
    this.widgets = new Stacks(changed);
    this.keys = new Stacks(changed);
    this.jobs = new Stacks(changed);
    this.windowModules = new Stacks(changed);
    this.agents = new Stacks(changed);
    this.agentPrompts = new Stacks(changed);
    this.slots = new Stacks(changed);
    this.toolHooks = new Stacks(changed);
    this.mcp = new Stacks(changed);
    this.tools = new Stacks(changed);
    this.searchProviders = new Stacks(changed);
    this.uris = new Stacks(changed);
    this.readers = new Stacks(changed);
    this.settings = new Stacks(changed);
    this.modelProviders = new Stacks(changed);
    this.localWorkspaces = new Stacks(changed);
    this.peers = new Stacks(changed);
    this.vcs = new Stacks(changed);
  }

  /** Replaces the errors of the last load of the init files. */
  setErrors(errors: InitError[]): void {
    this.errors = errors;
    this.changed();
  }

  /** Calls the live definition of method `name`; `undefined` when there is none. */
  method(name: string): ((params: unknown, caller: MethodCaller) => unknown) | undefined {
    const handler = this.methods.get(name)?.value;
    return handler && ((params, caller) => handler(params as never, caller));
  }

  registry(): Registry {
    const localWorkspaces = this.localWorkspaces.ordered().map(([path]) => path);
    const modelProviders = this.modelProviders.sorted().map(([, { value }]) => value);
    return {
      ...(this.vcs.live().length === 0 ? {} : { vcs: true as const }),
      methods: this.methods.sorted().map(([name, { origin }]) => ({ name, origin })),
      views: this.views.ordered().map(([id, { value, origin }]) => ({ id, ...value, origin })),
      widgets: this.widgets.sorted().map(([name, { value, origin }]) => ({ name, path: value, origin })),
      keys: this.keys.sorted().map(([, { value, origin }]) => ({ ...value, origin })),
      jobs: this.jobsBeforeReload ?? this.jobRegistry(),
      windowModules: this.windowModules.ordered().map(([path, { origin }]) => ({ path, origin })),
      agents: this.agentContext(),
      slots: this.slots.sorted().map(([name, { value, origin }]) => ({ name, ref: value, origin })),
      toolHooks: this.toolHooks.live().map(([, { origin }]) => ({ origin })),
      mcp: this.mcp.sorted().map(([name, { value, origin }]) => ({ name, config: value, origin })),
      tools: this.tools.sorted().map(([, { value, origin }]) => ({ ...value.declared, origin })),
      searchProviders: this.searchProviders.ordered().map(([, { value, origin }]) => ({ ...value.declared, origin })),
      uris: this.uris.sorted().map(([, { value, origin }]) => ({ ...value.declared, origin })),
      readers: this.readers.sorted().map(([, { value, origin }]) => ({ ...value.declared, origin })),
      settings: this.settings.live().map(([, { value, origin }]) => ({ declared: value, origin })),
      ...(modelProviders.length === 0 ? {} : { modelProviders }),
      ...(localWorkspaces.length === 0 ? {} : { localWorkspaces }),
      errors: this.errors,
    };
  }

  private jobRegistry(): Registry["jobs"] {
    return this.jobs.sorted().map(([name, { value, origin }]) => ({
      name,
      job: value.definition,
      run: value.run !== undefined,
      ...(value.runHash === undefined ? {} : { runHash: value.runHash }),
      origin,
    }));
  }

  /**
   * Hide intermediate job removals (DMN-1452). Workspace init-time calls still need live tools.
   * In the user host an import and its sidebar slots have to survive or disappear together
   * (UI-1726): don't publish the unload part of a reload as a change of settings.
   */
  async batchJobs<T>(load: () => Promise<T>): Promise<T> {
    this.jobsBeforeReload = this.jobRegistry();
    this.reloadingImports = this.methods.sorted().some(([name]) => name.startsWith("remote.index."));
    try {
      return await load();
    } finally {
      this.jobsBeforeReload = undefined;
      this.reloadingImports = false;
      this.publish();
    }
  }

  /** In declaration order, named prompts precede the effective unnamed context (AGT-511). */
  private agentContext(): Registry["agents"] {
    const unnamed = this.agents.get(AGENTS_KEY);
    const named = this.agentPrompts.live().map(([, declared]) => declared);
    const first = named[0];
    if (first === undefined) return unnamed ? { ...unnamed.value, origin: unnamed.origin } : null;
    const prompt = [...named.map(({ value }) => value), unnamed?.value.prompt ?? ""]
      .map((text) => text.trim())
      .filter(Boolean)
      .join("\n\n");
    return { ...unnamed?.value, prompt, origin: unnamed?.origin ?? first.origin };
  }

  /** Sends the registry unless the kernel already has this one. */
  private publish(): void {
    if (this.reloadingImports) return;
    // A token can change even when no public declaration changed.
    this.sendPeers?.(this.peers.sorted().map(([, { value }]) => value));
    const registry = this.registry();
    const key = JSON.stringify(registry);
    if (key === this.sent) return;
    this.sent = key;
    this.send(registry);
  }

  private changed(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.publish();
    });
  }
}

/** The one key of `Declarations.agents`: a later context replaces the earlier one. */
export const AGENTS_KEY = "context";

/** Where a declaration comes from, and the folder its relative paths start from. */
export interface Origin {
  label: string;
  dir: string;
}

/**
 * The origin of each plugin the host loads (its init file, or `eval:<name>`), keyed by fiber. A declaration belongs
 * to the nearest marked fiber above the calling plugin, so the plugins an init file loads count as that file.
 */
export class Origins {
  private readonly byFiber = new Map<number, Origin>();

  /** `dir`: where the host's own declarations resolve their paths (the workspace folder). */
  constructor(private readonly dir: string) {}

  /** Marks the fiber of `ctx` (a plugin's own context) with `origin`; the returned function forgets it. */
  mark(ctx: Context, origin: Origin): () => void {
    const uid = ctx.fiber.uid;
    if (uid === null) return () => {};
    this.byFiber.set(uid, origin);
    return () => this.byFiber.delete(uid);
  }

  /** The origin of a declaration made from `ctx`. */
  of(ctx: Context): Origin {
    let fiber: Fiber = ctx.fiber;
    for (;;) {
      const origin = fiber.uid === null ? undefined : this.byFiber.get(fiber.uid);
      if (origin !== undefined) return origin;
      const parent = fiber.parent.fiber;
      if (parent.uid === fiber.uid) return { label: HOST_ORIGIN, dir: this.dir };
      fiber = parent;
    }
  }

  /**
   * The name of the nearest named plugin at or above `ctx` below its init file or eval (`{ name, apply }`, or a named
   * function other than `default`); `undefined` for the init file's or eval's own code and for the host's.
   */
  pluginName(ctx: Context): string | undefined {
    let fiber: Fiber = ctx.fiber;
    for (;;) {
      if (fiber.uid !== null && this.byFiber.has(fiber.uid)) return undefined;
      const name = fiber.runtime?.name;
      if (name && name !== "default") return name;
      const parent = fiber.parent.fiber;
      if (parent.uid === fiber.uid) return undefined;
      fiber = parent;
    }
  }
}
