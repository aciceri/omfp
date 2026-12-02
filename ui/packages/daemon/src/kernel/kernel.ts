/**
 * The kernel's state and methods: the workspaces of the command line with their hosts, the stored threads with their
 * logs and hosts, and the `index` topic's log (workspaces, thread summaries, the default theme and settings). Every
 * change of a workspace or a thread summary is pushed to the index as `workspace_upserted` / `thread_upserted` /
 * `thread_removed`. The methods take the protocol's params as sent and throw `RpcFailure` with a protocol code.
 */

import { mkdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ThreadEvent, ThreadState } from "@omfp/core";
import type {
  IndexEvent,
  IndexSnapshot,
  ParsedTopic,
  PromptBehavior,
  PromptResult,
  ThreadSummary,
  ThreadsStopped,
  WorkspaceList,
} from "@omfp/protocol";
import type { ModelChoice, PromptParams } from "../contracts.ts";
import { RpcFailure } from "../rpc.ts";
import { Params, ProtocolError, toErrorBody } from "./errors.ts";
import { EventLog } from "./event-log.ts";
import { secret, ulid, workspaceId } from "./ids.ts";
import { Store } from "./store.ts";
import { ThreadRuntime } from "./threads.ts";
import { type HostTiming, WorkspaceRuntime, workspaceNames } from "./workspaces.ts";

/** Index events kept for replay. */
const INDEX_CAPACITY = 512;
/** Words and characters of a first message that make a thread's placeholder title (DMN-073). */
const PLACEHOLDER_WORDS = 6;
const PLACEHOLDER_CHARS = 48;

/** How the kernel runs. */
export interface KernelOptions {
  /** Holds the store, the threads' session directories and pi's agent directory. */
  dataDir: string;
  /** The workspace folders, in the left column's order. */
  workspaces: string[];
  /** The model of every thread; without one, threads cannot start. */
  model: ModelChoice | undefined;
  threadHost: URL | string;
  workspaceHost: URL | string;
  timing: HostTiming;
  /** The user's init file, loaded in every workspace host before the workspace's own. */
  userInit: string | undefined;
  log: (line: string) => void;
}

/** One running kernel. */
export class Kernel {
  readonly index: EventLog<IndexEvent, IndexSnapshot>;
  readonly #store: Store;
  readonly #workspaces = new Map<string, WorkspaceRuntime>();
  /** Every thread of a known workspace, oldest first. */
  readonly #threads = new Map<string, ThreadRuntime>();

  constructor(private readonly options: KernelOptions) {
    mkdirSync(join(options.dataDir, "pi-agent"), { recursive: true });
    this.#store = new Store(join(options.dataDir, "omfp.sqlite"));
    const now = Date.now();
    const paths = [...new Set(options.workspaces.map(workspaceFolder))];
    const names = workspaceNames(paths);
    const hosting = {
      entry: options.workspaceHost,
      timing: options.timing,
      userInit: options.userInit,
      log: options.log,
    };
    paths.forEach((path, position) => {
      const row = this.#store.workspace(workspaceId(path), path, now);
      this.#workspaces.set(row.id, new WorkspaceRuntime(row, names[position] ?? path, position, hosting));
    });
    for (const row of this.#store.threads()) {
      const workspace = this.#workspaces.get(row.workspaceId);
      if (workspace !== undefined) this.#threads.set(row.id, this.#thread(row, workspace));
    }
    this.index = new EventLog("index", secret(12), this.#snapshot(), applyIndex, INDEX_CAPACITY);
  }

  /** Starts every workspace host; one that fails is restarted by its supervisor, or answers calls with its error. */
  start(): void {
    for (const workspace of this.#workspaces.values()) {
      workspace.host.start().catch(() => {});
    }
  }

  /** Terminates every host and closes the store. */
  stop(): void {
    for (const thread of this.#threads.values()) thread.stop();
    for (const workspace of this.#workspaces.values()) workspace.host.stop();
    this.#store.close();
  }

  /**
   * Gets a topic ready to be followed: a thread's is hydrated from its session file first, without starting its
   * host. `not_found` for an unknown thread.
   */
  async prepare(topic: ParsedTopic): Promise<void> {
    if (topic.kind === "thread") await this.#threadById(topic.id).hydrate();
  }

  /** The log of a topic; `not_found` for an unknown thread, `bad_request` for kinds this daemon has not. */
  topic(topic: ParsedTopic): EventLog<IndexEvent, IndexSnapshot> | EventLog<ThreadEvent, ThreadState> {
    if (topic.kind === "index") return this.index;
    if (topic.kind === "thread") return this.#threadById(topic.id).log;
    throw new RpcFailure("bad_request", `this daemon has no \`${topic.kind}\` topics`);
  }

  /** `workspaces.list`. */
  workspaceList(): WorkspaceList {
    return { workspaces: [...this.#workspaces.values()].map((workspace) => this.#workspaceDto(workspace)) };
  }

  /** `threads.create`: in an existing workspace, with an optional title and first prompt. */
  async createThread(raw: unknown, client: string): Promise<ThreadSummary> {
    const params = new Params("threads.create", raw);
    const target = params.optionalObject("workspace");
    if (target === undefined) {
      throw new RpcFailure(
        "bad_request",
        'threads.create requires workspace: use { id: "…" } for an existing workspace or { new: { … } } for a new workspace',
      );
    }
    if (target.has("new")) {
      throw new RpcFailure("bad_request", 'this daemon creates threads in existing workspaces only: { id: "…" }');
    }
    const workspace = this.#workspaceById(target.string("id"));
    const title = params.optionalString("title")?.trim() ?? "";
    const prompt = params.optionalString("prompt") ?? "";
    noImages(params);
    const now = Date.now();
    const row = {
      id: ulid(now),
      workspaceId: workspace.id,
      // Untitled until its first admitted message names it (DMN-073).
      title,
      titleSource: title === "" ? ("placeholder" as const) : ("set" as const),
      client,
      createdAt: now,
      updatedAt: now,
      position: this.#threadIds(workspace.id).length,
    };
    this.#store.insertThread(row);
    const thread = this.#thread(row, workspace);
    this.#threads.set(row.id, thread);
    this.index.push({ kind: "thread_upserted", thread: thread.summary() });
    this.index.push({ kind: "workspace_upserted", workspace: this.#workspaceDto(workspace) });
    if (prompt !== "") {
      try {
        await thread.start();
      } catch (error) {
        // The thread's host never ran for it: the call leaves nothing behind (DMN-211).
        this.#remove(thread, workspace);
        throw error;
      }
      try {
        await thread.prompt({ text: prompt });
      } catch (error) {
        // The thread exists: say which one, so the client can send the prompt again (DMN-211).
        const body = toErrorBody(error);
        const details = typeof body.details === "object" && body.details !== null ? body.details : {};
        throw new ProtocolError({ ...body, details: { ...details, threadId: thread.id } });
      }
      this.#admitted(thread, prompt);
    }
    return thread.summary();
  }

  /** `thread.prompt`. */
  async prompt(raw: unknown): Promise<PromptResult> {
    const params = new Params("thread.prompt", raw);
    const thread = this.#threadById(params.string("threadId"));
    const text = params.string("text");
    const behavior = params.optionalString("behavior");
    if (behavior !== undefined && behavior !== "steer" && behavior !== "followUp") {
      throw params.invalid("`behavior` must be `steer` or `followUp`");
    }
    noImages(params);
    const prompt: PromptParams = behavior === undefined ? { text } : { text, behavior: behavior as PromptBehavior };
    const accepted = await thread.prompt(prompt);
    this.#admitted(thread, text);
    return { agentInvoked: true, promptId: accepted.promptId };
  }

  /**
   * A message the thread's host accepted: the thread was used now, and its first message names it while it is still
   * untitled (DMN-073, DMN-226); a set title is never replaced.
   */
  #admitted(thread: ThreadRuntime, text: string): void {
    thread.row.updatedAt = Date.now();
    this.#store.touchThread(thread.id, thread.row.updatedAt);
    if (thread.row.titleSource === "placeholder" && thread.row.title === "") {
      const title = placeholderTitle(text);
      if (title !== "" && this.#store.namePlaceholder(thread.id, title)) thread.row.title = title;
    }
    this.index.push({ kind: "thread_upserted", thread: thread.summary() });
  }

  /** `thread.state`: starts the thread's host and answers the thread's state. */
  async threadState(raw: unknown): Promise<ThreadState> {
    const thread = this.#threadById(new Params("thread.state", raw).string("threadId"));
    await thread.hydrate();
    await thread.start();
    return thread.log.state;
  }

  /** `thread.stop`. */
  stopThread(raw: unknown): ThreadsStopped {
    const params = new Params("thread.stop", raw);
    params.optionalBoolean("cascade");
    const thread = this.#threadById(params.string("threadId"));
    thread.stop();
    return { threadIds: [thread.id] };
  }

  /** `workspace.call`: a method the workspace's `init.ts` or an eval defined. */
  workspaceCall(raw: unknown): Promise<unknown> {
    const params = new Params("workspace.call", raw);
    const workspace = this.#workspaceById(params.string("workspaceId"));
    return workspace.call(params.string("method"), params.raw("params") ?? null);
  }

  #thread(row: ThreadRuntime["row"], workspace: WorkspaceRuntime): ThreadRuntime {
    return new ThreadRuntime(row, {
      dataDir: this.options.dataDir,
      model: this.options.model,
      entry: this.options.threadHost,
      timing: this.options.timing,
      workspace,
      log: this.options.log,
      changed: (thread) => {
        if (this.#threads.get(thread.id) === thread) {
          this.index.push({ kind: "thread_upserted", thread: thread.summary() });
        }
      },
    });
  }

  #remove(thread: ThreadRuntime, workspace: WorkspaceRuntime): void {
    this.#threads.delete(thread.id);
    thread.stop();
    this.#store.deleteThread(thread.id);
    this.index.push({ kind: "thread_removed", threadId: thread.id });
    this.index.push({ kind: "workspace_upserted", workspace: this.#workspaceDto(workspace) });
  }

  #threadById(id: string): ThreadRuntime {
    const thread = this.#threads.get(id);
    if (thread === undefined) throw new RpcFailure("not_found", `no thread \`${id}\``);
    return thread;
  }

  #workspaceById(id: string): WorkspaceRuntime {
    const workspace = this.#workspaces.get(id);
    if (workspace === undefined) throw new RpcFailure("not_found", `no workspace \`${id}\``);
    return workspace;
  }

  #threadIds(workspaceId: string): string[] {
    const ids: string[] = [];
    for (const thread of this.#threads.values()) {
      if (thread.row.workspaceId === workspaceId) ids.push(thread.id);
    }
    return ids;
  }

  #workspaceDto(workspace: WorkspaceRuntime) {
    return workspace.dto(this.#threadIds(workspace.id));
  }

  #snapshot(): IndexSnapshot {
    return {
      workspaces: this.workspaceList().workspaces,
      threads: [...this.#threads.values()].map((thread) => thread.summary()),
      // No user theme or config file yet: the values a daemon without them sends.
      theme: { css: null },
      settings: { ui: {}, keymap: [], error: null },
      init: null,
      models: null,
      login: null,
    };
  }
}

/** The absolute, resolved path of a workspace folder given on the command line; throws unless it is a directory. */
function workspaceFolder(path: string): string {
  const resolved = realpathSync(path);
  if (!statSync(resolved).isDirectory()) throw new Error(`workspace ${path} is not a directory`);
  return resolved;
}

/** Images are not supported by this daemon yet. */
function noImages(params: Params): void {
  const images = params.raw("images");
  if (Array.isArray(images) && images.length > 0) throw params.invalid("images are not supported by this daemon yet");
}

/**
 * The placeholder title of a first message (port of the Rust daemon's `titles::placeholder`, DMN-073): its first
 * {@link PLACEHOLDER_WORDS} words, at most {@link PLACEHOLDER_CHARS} characters, `…` when cut; `""` without words.
 */
function placeholderTitle(message: string): string {
  const words = message.split(/\s+/).filter((word) => word !== "");
  let title = "";
  for (const word of words.slice(0, PLACEHOLDER_WORDS)) {
    const candidate = title === "" ? word : `${title} ${word}`;
    if ([...candidate].length > PLACEHOLDER_CHARS) {
      return `${title === "" ? [...word].slice(0, PLACEHOLDER_CHARS).join("") : title}…`;
    }
    title = candidate;
  }
  return words.length > PLACEHOLDER_WORDS ? `${title}…` : title;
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
