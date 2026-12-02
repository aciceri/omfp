/**
 * One thread in the kernel: its row, the event log of its `thread/<id>` topic (the `ThreadEvent`s its host sends,
 * folded by the `@omfp/core` reducer), and its supervised thread host (`hosts/thread.ts`, one pi session), started on
 * demand. The kernel owns the `process` events: `starting` before a start, `running` once the host's `init` answered,
 * `failed` (then `starting` again when the supervisor restarts it) when it went away, `stopped` on `thread.stop`. Every
 * successful start begins a new epoch of the topic. Before its host ever ran, the topic is hydrated once from the
 * thread's newest session file (`history.ts`). The host's `kernel.workspace_eval` calls go to the thread's workspace
 * host. Whenever the reducer changes what the thread's `ThreadSummary` shows (process, settled, needs attention), the
 * kernel hears it to update the index.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { emptyThreadState, type ProcessState, reduce, type ThreadEvent, type ThreadState } from "@omfp/core";
import type { ThreadSummary } from "@omfp/protocol";
import {
  type EvalParams,
  KernelMethodsForThreads,
  type ModelChoice,
  type PromptAccepted,
  type PromptParams,
  type ThreadInit,
  ThreadMethods,
  ThreadNotices,
} from "../contracts.ts";
import { RpcFailure } from "../rpc.ts";
import { Host } from "../supervisor.ts";
import { hostFailure } from "./errors.ts";
import { EventLog } from "./event-log.ts";
import { sessionHistory } from "./history.ts";
import { secret } from "./ids.ts";
import type { ThreadRow } from "./store.ts";
import type { HostTiming, WorkspaceRuntime } from "./workspaces.ts";

/** Events of a thread kept for replay. */
const THREAD_CAPACITY = 4096;

/** What a thread needs from the kernel. */
export interface ThreadContext {
  dataDir: string;
  model: ModelChoice | undefined;
  entry: URL | string;
  timing: HostTiming;
  workspace: WorkspaceRuntime;
  /** The thread's summary may have changed. */
  changed(thread: ThreadRuntime): void;
  log(line: string): void;
}

/** One thread. */
export class ThreadRuntime {
  readonly log: EventLog<ThreadEvent, ThreadState>;
  #host: Host | undefined;
  /** What the summary showed of the state at the last `changed`. */
  #shown: Shown;
  #hydration: Promise<void> | undefined;

  constructor(
    readonly row: ThreadRow,
    private readonly context: ThreadContext,
  ) {
    this.log = new EventLog(`thread/${row.id}`, secret(12), emptyThreadState(), reduce, THREAD_CAPACITY);
    this.#shown = this.#stateShown();
  }

  /** The thread's own pi session directory. */
  get sessionDir(): string {
    return join(this.context.dataDir, "threads", this.id, "sessions");
  }

  /**
   * Fills the topic with the newest session's transcript, once, unless the host already sent its own history: what a
   * window shows of a thread whose host is not running.
   */
  hydrate(): Promise<void> {
    this.#hydration ??= sessionHistory(this.sessionDir).then(
      (history) => {
        if (history !== undefined && this.log.state.session === null) this.push(history);
      },
      (error: unknown) => this.context.log(`thread ${this.id}: cannot read its session: ${String(error)}`),
    );
    return this.#hydration;
  }

  get id(): string {
    return this.row.id;
  }

  /** The thread as the `index` topic shows it. */
  summary(): ThreadSummary {
    const { process, settled, interactions } = this.log.state;
    return {
      id: this.id,
      title: this.row.title,
      titleSource: this.row.titleSource,
      workspaceId: this.row.workspaceId,
      process,
      settled,
      needsAttention: interactions.length > 0,
      provenance: { createdBy: { kind: "user" }, client: this.row.client },
      createdAt: this.row.createdAt,
      updatedAt: this.row.updatedAt,
      position: this.row.position,
    };
  }

  /** Applies one event to the thread's topic. */
  push(event: ThreadEvent): void {
    this.log.push(event);
    const shown = this.#stateShown();
    const before = this.#shown;
    if (shown.process !== before.process || shown.settled !== before.settled || shown.attention !== before.attention) {
      this.#shown = shown;
      this.context.changed(this);
    }
  }

  /** Starts the thread's host unless it runs; fails with `thread_failed` when it cannot start. */
  async start(): Promise<Host> {
    const model = this.context.model;
    if (model === undefined) {
      throw new RpcFailure("thread_failed", "no model configured: start the daemon with --model or --faux");
    }
    const host = this.#host ?? this.#createHost(model);
    this.#host = host;
    if (host.state === "running") return host;
    if (host.state !== "starting") this.#process({ state: "starting" });
    try {
      await host.start();
    } catch (error) {
      throw new RpcFailure("thread_failed", error instanceof Error ? error.message : String(error));
    }
    return host;
  }

  /** Sends a prompt to the thread's host, started first when needed. */
  async prompt(params: PromptParams): Promise<PromptAccepted> {
    const host = await this.start();
    try {
      return (await host.call(ThreadMethods.prompt, params)) as PromptAccepted;
    } catch (error) {
      throw hostFailure(error, "thread_failed");
    }
  }

  /** Terminates the thread's host, if any runs. */
  stop(): void {
    const host = this.#host;
    if (host === undefined || host.state === "stopped") return;
    host.stop();
    this.#process({ state: "stopped" });
  }

  #createHost(model: ModelChoice): Host {
    const sessionDir = this.sessionDir;
    mkdirSync(sessionDir, { recursive: true });
    const init: ThreadInit = {
      threadId: this.id,
      workspaceId: this.row.workspaceId,
      cwd: this.context.workspace.path,
      sessionDir,
      agentDir: join(this.context.dataDir, "pi-agent"),
      model,
    };
    return new Host(
      { name: `thread/${this.id}`, entry: this.context.entry, init, ...this.context.timing },
      {
        attach: (endpoint) => {
          endpoint.onNotice(ThreadNotices.event, (payload) => this.push(payload as ThreadEvent));
          endpoint.handle(KernelMethodsForThreads.eval, (params) => this.context.workspace.eval(params as EvalParams));
        },
        started: () => {
          // A new process: positions of the previous one cannot be resumed.
          this.log.newEpoch(secret(12));
          this.#process({ state: "running" });
        },
        exited: (exit, willRestart) => {
          this.#process({ state: "failed", message: exit.message });
          if (willRestart) this.#process({ state: "starting" });
        },
      },
    );
  }

  #process(state: ProcessState): void {
    this.push({ kind: "process", state });
  }

  #stateShown(): Shown {
    const { process, settled, interactions } = this.log.state;
    return { process, settled, attention: interactions.length > 0 };
  }
}

/** The parts of a thread's state its summary shows; the reducer replaces `process` only when it changes. */
interface Shown {
  process: ProcessState;
  settled: boolean;
  attention: boolean;
}
