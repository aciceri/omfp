/**
 * Jobs (DMN-080, DMN-081, DMN-215; port of the Rust daemon's `jobs/mod.rs`): shell commands the daemon runs for a
 * workspace, each as `sh -c <command>` in its own process group (`Bun.spawn` with `detached`, so `setsid`), its
 * output lines published on the `job/<id>` topic (PRT-041). Jobs live in memory and belong to their workspace, not to
 * a client; the thread whose agent started one is kept (DMN-162). Runs of `run` jobs (code in the workspace host) get
 * a `job/<id>` topic too, fed by the host's notices (`virtual`). Each run is a `job` span from its start (in the
 * caller's trace: an agent's tool call, a window's request) to its end, counted in `omfp.job.runs` by outcome
 * (DMN-1268); its command is an attribute only with `telemetry.includeContent`.
 */

import { constants } from "node:os";
import type { JobEvent, JobInfo, JobLine, JobProgress, JobState, JobStream } from "@omfp/protocol";
import type { Span } from "@opentelemetry/api";
import type { EventLog } from "../../kernel/event-log.ts";
import { ulid } from "../../kernel/ids.ts";
import { preferCommandForOom } from "../../oom.ts";
import { RpcFailure } from "../../rpc.ts";
import { countError, endSpan, includeContent, instruments, tracer } from "../../telemetry/signals.ts";

/** A longer output line is cut into pieces of at most this many bytes. */
export const LINE_BYTES = 64 * 1024;
/**
 * The topic's state keeps the newest lines weighing at most this much: a line weighs its text plus
 * {@link LINE_OVERHEAD}, so empty lines are bounded too.
 */
export const KEPT_TEXT_BYTES = 1024 * 1024;
/** What a kept line weighs beyond its text: about its `{ stream, text }` object as JSON. */
export const LINE_OVERHEAD = 32;
/** Events kept for replay. */
export const REPLAY_EVENTS = 4096;
/** Finished jobs kept per workspace; the oldest finished one is forgotten first. */
export const FINISHED_KEPT = 32;
/** How long a job's shell has after SIGTERM before its group gets SIGKILL. */
export const KILL_GRACE_MS = 2_000;
/** How often a killed job is checked for an exited shell and an empty group. */
const LEFTOVER_POLL_MS = 50;
/**
 * How long `close` waits for a killed job's outputs to close after its SIGKILL: a process that left the group (`setsid`)
 * may hold them open for ever.
 */
const CLOSE_OUTPUTS_MS = 1_000;
/** A declared run keeps at most this many of its last lines in the store (DMN-330)… */
export const TAIL_LINES = 200;
/** …totalling at most this much text. */
export const TAIL_BYTES = 64 * 1024;

/** Makes the event log of a topic (`KernelContext.topics.log`). */
export type LogFactory = <E, S>(
  name: string,
  state: S,
  apply: (state: S, event: E) => S,
  capacity?: number,
) => EventLog<E, S>;

/** How a run ended (DMN-327, DMN-330). */
export interface RunExit {
  code: number | null;
  signal: number | null;
  endedAt: number;
  /** The daemon signalled the run (`jobs.kill`, a teardown, the shutdown). */
  killed: boolean;
  /** The first request that signalled a command run. */
  stopReason: string | null;
  /** Its last {@link TAIL_LINES} lines, at most {@link TAIL_BYTES} of text, oldest first. */
  tail: JobLine[];
  /** Every line it printed. */
  lineCount: number;
}

/**
 * The state of a `job/<id>` topic: a `JobState` (its `toJSON`) whose lines are a queue with a moving head, so the
 * 1 MiB cap ({@link KEPT_TEXT_BYTES}, counting {@link LINE_OVERHEAD} per line) costs nothing per line.
 */
export class JobTopic {
  #lines: JobLine[];
  #head = 0;
  /** What the kept lines weigh: their text plus {@link LINE_OVERHEAD} each. */
  #weight: number;

  constructor(
    public job: JobInfo,
    lines: JobLine[] = [],
    public dropped = 0,
  ) {
    this.#lines = lines;
    this.#weight = lines.reduce((total, line) => total + line.text.length + LINE_OVERHEAD, 0);
  }

  get lines(): JobLine[] {
    return this.#lines.slice(this.#head);
  }

  /** Every line it ever had. */
  get lineCount(): number {
    return this.dropped + this.#lines.length - this.#head;
  }

  push(line: JobLine): void {
    this.#lines.push(line);
    this.#weight += line.text.length + LINE_OVERHEAD;
    while (this.#weight > KEPT_TEXT_BYTES && this.#head < this.#lines.length) {
      this.#weight -= (this.#lines[this.#head]?.text.length ?? 0) + LINE_OVERHEAD;
      this.#head += 1;
      this.dropped += 1;
    }
    if (this.#head > 4096 && this.#head * 2 > this.#lines.length) {
      this.#lines = this.#lines.slice(this.#head);
      this.#head = 0;
    }
  }

  /** The last lines the store keeps (DMN-330). */
  tail(): JobLine[] {
    const tail: JobLine[] = [];
    let bytes = 0;
    for (let at = this.#lines.length - 1; at >= this.#head && tail.length < TAIL_LINES; at--) {
      const line = this.#lines[at];
      if (line === undefined) break;
      bytes += line.text.length;
      if (bytes > TAIL_BYTES) break;
      tail.push(line);
    }
    return tail.reverse();
  }

  /** The newest output as text, at most `maxChars` characters (its newest lines, whole when they fit). */
  text(maxChars: number): string {
    const parts: string[] = [];
    let chars = 0;
    for (let at = this.#lines.length - 1; at >= this.#head; at--) {
      const text = this.#lines[at]?.text ?? "";
      if (chars + text.length + 1 > maxChars) {
        if (parts.length === 0) parts.push(text.slice(text.length - maxChars));
        break;
      }
      parts.push(text);
      chars += text.length + 1;
    }
    return parts.reverse().join("\n");
  }

  toJSON(): JobState {
    return { job: this.job, lines: this.lines, dropped: this.dropped };
  }
}

/** The reducer of `job/<id>` (PRT-041). */
function apply(topic: JobTopic, event: JobEvent): JobTopic {
  if (event.kind === "job_output") {
    topic.push({ stream: event.stream, text: event.text });
  } else {
    topic.job = {
      ...topic.job,
      status: { state: "exited", code: event.code ?? null, signal: event.signal ?? null, endedAt: event.endedAt },
    };
  }
  return topic;
}

/** A job the engine holds, running or finished. */
export interface Job {
  readonly id: string;
  readonly workspaceId: string;
  /** The thread whose agent started it (DMN-162). */
  readonly startedBy: string | undefined;
  /** The tool call that started it, when an agent's background tool did. */
  readonly toolCallId: string | undefined;
  /** The label its agent gave it (`job_start`'s `name`), unique among its thread's running jobs. */
  readonly name: string | undefined;
  readonly log: EventLog<JobEvent, JobTopic>;
  /** The latest progress report, if any (AGT-326). */
  readonly progress: JobProgress | undefined;
  /** Set once the shell exited and both outputs closed (`job_exited` published). */
  readonly finished: boolean;
  /** The daemon signalled it. */
  readonly killed: boolean;
}

class Entry implements Job {
  progress: JobProgress | undefined;
  finished = false;
  stopReason: string | null = null;

  get killed(): boolean {
    return this.stopReason !== null;
  }
  /** Set once the shell was reaped. */
  shellExited = false;
  readonly ended: Promise<void>;
  readonly #ended: () => void;

  constructor(
    readonly id: string,
    readonly workspaceId: string,
    readonly startedBy: string | undefined,
    readonly toolCallId: string | undefined,
    readonly name: string | undefined,
    readonly log: EventLog<JobEvent, JobTopic>,
    /** The process group (the shell's pid); `undefined` for a virtual job. */
    readonly group: number | undefined,
  ) {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.ended = promise;
    this.#ended = resolve;
  }

  markEnded(): void {
    this.progress = undefined;
    this.finished = true;
    this.#ended();
  }

  /** Whether the group still has a member; only meaningful once the shell exited. */
  groupAlive(): boolean {
    if (this.group === undefined) return false;
    try {
      process.kill(-this.group, 0);
      return true;
    } catch (error) {
      // EPERM: a member exists but is not ours; only ESRCH means empty.
      return !(error instanceof Error && "code" in error && error.code === "ESRCH");
    }
  }

  signal(signal: NodeJS.Signals): void {
    if (this.group === undefined) return;
    // Once the shell exited, the group id stays the job's only while the group has a member (DMN-081).
    if (this.shellExited && !this.groupAlive()) return;
    try {
      process.kill(-this.group, signal);
    } catch {
      // The group may be gone already.
    }
  }

  /**
   * SIGTERM to the group now, SIGKILL {@link KILL_GRACE_MS} later unless the shell exited and the group emptied
   * meanwhile (DMN-081); resolves then. A finished job whose group still has members (a child it left in the
   * background) is signalled the same way; a job whose group is empty is not signalled at all.
   */
  terminate(reason: string): Promise<void> {
    if (this.group === undefined || (this.shellExited && !this.groupAlive())) return Promise.resolve();
    // A finished job keeps how it ended; only its leftovers go.
    if (!this.finished) this.stopReason ??= reason;
    this.signal("SIGTERM");
    const deadline = Date.now() + KILL_GRACE_MS;
    const { promise, resolve } = Promise.withResolvers<void>();
    const check = () => {
      if (this.shellExited && !this.groupAlive()) {
        resolve();
      } else if (Date.now() >= deadline) {
        this.signal("SIGKILL");
        resolve();
      } else {
        setTimeout(check, LEFTOVER_POLL_MS);
      }
    };
    setTimeout(check, LEFTOVER_POLL_MS);
    return promise;
  }
}

/** What starts a job. */
export interface StartSpec {
  workspaceId: string;
  /** The folder the shell runs in. */
  folder: string;
  command: string;
  /** The thread whose agent asked, if one did. */
  startedBy?: string;
  /** The tool call of that agent that started it. */
  toolCallId?: string;
  /** Its agent's label for it; `conflict` while a running job of the same thread has it. */
  name?: string;
  /** A job of the same workspace this one takes the place of (DMN-215). */
  replaces?: string;
  /** Hears how it ended (declared runs). */
  onExit?: (exit: RunExit) => void;
}

/** A virtual job: the `job/<id>` topic of a run of code in the workspace host, fed by hand. */
export interface VirtualJob {
  readonly info: JobInfo;
  line(text: string, stream?: JobStream): void;
  /** Publishes `job_exited` (once) and returns how it ended. */
  end(code: number | null, killed: boolean): RunExit;
}

/** Every job of the daemon. */
export class JobEngine {
  readonly #jobs = new Map<string, Entry>();
  /** Includes replaced jobs until the original process and its output streams finish (AGT-539). */
  readonly #active = new Map<string, Set<string>>();
  /** The finished jobs of each workspace, oldest first. */
  readonly #finished = new Map<string, string[]>();
  /**
   * Finished jobs past their workspace's kept history whose group still has members: kept (killable, followed,
   * killed at shutdown) until the group empties.
   */
  readonly #lingering = new Set<string>();
  /**
   * Replaced jobs being killed (DMN-215): forgotten at once, yet the shutdown still kills them until their termination
   * completed.
   */
  readonly #retiring = new Set<Entry>();
  readonly #startListeners = new Set<(job: Job) => void>();
  readonly #progressListeners = new Set<(job: Job) => void>();
  readonly #outputListeners = new Set<(job: Job, line: JobLine) => void>();
  readonly #endListeners = new Set<(job: Job) => void>();
  /** The `job` span of each running job. */
  readonly #spans = new Map<string, Span>();
  #closed = false;

  constructor(
    private readonly logs: LogFactory,
    private readonly now: () => number = Date.now,
    /** The environment of each command (DMN-1411); without it, the process's own. */
    private readonly env?: () => Record<string, string>,
  ) {}

  /** Calls `listener` once a job started by {@link start} runs. */
  onStarted(listener: (job: Job) => void): () => void {
    this.#startListeners.add(listener);
    return () => this.#startListeners.delete(listener);
  }

  /** Calls `listener` after a job's progress changes. */
  onProgress(listener: (job: Job) => void): () => void {
    this.#progressListeners.add(listener);
    return () => this.#progressListeners.delete(listener);
  }

  /** Calls `listener` after each output line of any job, with that line. */
  onOutput(listener: (job: Job, line: JobLine) => void): () => void {
    this.#outputListeners.add(listener);
    return () => this.#outputListeners.delete(listener);
  }

  /** Calls `listener` once a job finished (after its `job_exited`). */
  onEnded(listener: (job: Job) => void): () => void {
    this.#endListeners.add(listener);
    return () => this.#endListeners.delete(listener);
  }

  /**
   * Runs `sh -c <command>` in `folder` (DMN-080): the daemon's environment, stdin `/dev/null`, a new process group.
   * `replaces` is killed if it still runs and forgotten at once; an unknown id is ignored, another workspace's is
   * `bad_request` (DMN-215).
   */
  start(spec: StartSpec): JobInfo {
    if (spec.command.trim() === "") throw new RpcFailure("bad_request", "the command is empty");
    if (this.#closed) throw new RpcFailure("internal", "the daemon is shutting down");
    const old = spec.replaces === undefined ? undefined : this.#jobs.get(spec.replaces);
    const named = spec.startedBy === undefined ? undefined : spec.name;
    if (named !== undefined && spec.startedBy !== undefined) {
      const same = this.startedBy(spec.startedBy).find((job) => job.name === named);
      if (same !== undefined) {
        throw new RpcFailure("conflict", `a job named \`${named}\` is already running (${same.id}): kill it first`);
      }
    }
    if (old !== undefined && old.workspaceId !== spec.workspaceId) {
      throw new RpcFailure("bad_request", `job ${old.id} belongs to another workspace`);
    }
    let shell: Bun.Subprocess<"ignore", "pipe", "pipe">;
    try {
      const command = spec.startedBy === undefined ? spec.command : preferCommandForOom(spec.command);
      shell = Bun.spawn(["sh", "-c", command], {
        cwd: spec.folder,
        ...(this.env === undefined ? {} : { env: this.env() }),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      });
    } catch (error) {
      throw new RpcFailure("internal", `cannot start the job: ${error instanceof Error ? error.message : error}`);
    }
    const info: JobInfo = {
      id: ulid(),
      workspaceId: spec.workspaceId,
      command: spec.command,
      startedAt: this.now(),
      status: { state: "running" },
    };
    const entry = new Entry(
      info.id,
      spec.workspaceId,
      spec.startedBy,
      spec.toolCallId,
      named,
      this.#log(info),
      shell.pid,
    );
    this.#jobs.set(info.id, entry);
    if (entry.startedBy !== undefined) {
      const active = this.#active.get(entry.startedBy) ?? new Set<string>();
      active.add(info.id);
      this.#active.set(entry.startedBy, active);
    }
    this.#trace(entry, spec.command);
    if (old !== undefined) {
      this.#forget(old.id);
      this.#retiring.add(old);
      void old.terminate("replaced by jobs.start").then(() => this.#retiring.delete(old));
    }
    void this.#follow(entry, shell, spec.onExit);
    for (const listener of [...this.#startListeners]) listener(entry);
    return info;
  }

  /** A `job/<id>` topic for a run of code in the workspace host, labelled `label`. */
  virtual(workspaceId: string, id: string, label: string): VirtualJob {
    const info: JobInfo = { id, workspaceId, command: label, startedAt: this.now(), status: { state: "running" } };
    const entry = new Entry(id, workspaceId, undefined, undefined, undefined, this.#log(info), undefined);
    this.#jobs.set(id, entry);
    this.#trace(entry, label);
    let exit: RunExit | undefined;
    return {
      info,
      line: (text, stream = "stdout") => {
        if (entry.finished) return;
        for (const line of text.split("\n")) this.#push(entry, stream, line);
      },
      end: (code, killed) => {
        exit ??= this.#exit(entry, code, null, killed);
        return exit;
      },
    };
  }

  /** The job `id`; `undefined` when unknown or forgotten. */
  get(id: string): Job | undefined {
    return this.#jobs.get(id);
  }

  /** The job `id`, `not_found` otherwise. */
  require(id: string): Job {
    const job = this.#jobs.get(id);
    if (job === undefined) throw new RpcFailure("not_found", `job ${id} not found`);
    return job;
  }

  /**
   * The job `ref` names for the agent of `threadId`: the job of that id, else the thread's running job of that name,
   * else its newest ended one; `not_found` otherwise.
   */
  resolve(threadId: string, ref: string): Job {
    return this.#resolve(threadId, ref);
  }

  #resolve(threadId: string, ref: string): Entry {
    const byId = this.#jobs.get(ref);
    if (byId !== undefined) return byId;
    const named = [...this.#jobs.values()].filter((job) => job.startedBy === threadId && job.name === ref);
    const job = named.find((candidate) => !candidate.finished) ?? named.at(-1);
    if (job === undefined) throw new RpcFailure("not_found", `no job ${ref} (neither an id nor a name of your jobs)`);
    return job;
  }

  /** Replaces or clears progress on a running job of this thread. */
  reportProgress(threadId: string, ref: string, progress: JobProgress | undefined): string {
    const job = this.#resolve(threadId, ref);
    if (job.startedBy !== threadId) throw new RpcFailure("unauthorized", `job ${job.id} is not yours`);
    if (job.finished) throw new RpcFailure("conflict", `job ${job.id} is no longer running`);
    const old = job.progress;
    if (old?.percent !== progress?.percent || old?.etaAt !== progress?.etaAt || old?.note !== progress?.note) {
      job.progress = progress;
      for (const listener of [...this.#progressListeners]) listener(job);
    }
    return job.id;
  }

  busy(threadId: string) {
    return this.#active.has(threadId);
  }
  /** The running jobs the agent of `threadId` started. */
  startedBy(threadId: string): Job[] {
    const entries: Job[] = [];
    for (const id of this.#active.get(threadId) ?? []) {
      const job = this.#jobs.get(id);
      // A replacement removes the old job from the visible list immediately.
      if (job) entries.push(job);
    }
    return entries;
  }

  /** The jobs the agent of `threadId` started that the engine holds, running or finished, in the order they started. */
  ofThread(threadId: string): Job[] {
    return [...this.#jobs.values()].filter((job) => job.startedBy === threadId);
  }

  /** SIGTERM to the job's group, SIGKILL 2 s later if not exited (DMN-081); `not_found` for an unknown job. */
  kill(id: string, reason = "stopped by jobs.kill"): void {
    const entry = this.#jobs.get(id);
    if (entry === undefined) throw new RpcFailure("not_found", `job ${id} not found`);
    void entry.terminate(reason);
  }

  /** Kills the jobs of a workspace that still have processes (DMN-081) and resolves once they finished. */
  async killWorkspace(workspaceId: string): Promise<void> {
    const alive = this.#alive((entry) => entry.workspaceId === workspaceId);
    await Promise.all(alive.map(async (entry) => Promise.all([entry.terminate("workspace removed"), entry.ended])));
  }

  /** Terminate only this thread's jobs. A slot owner needs confirmation before reassigning it (AGT-549). */
  killStartedBy(threadId: string): Promise<boolean> {
    return this.#drain(
      this.#alive((entry) => entry.startedBy !== undefined && entry.startedBy === threadId),
      "thread stopped",
    );
  }

  /**
   * At shutdown: no job starts any more, every job that still has processes — running, or finished with leftovers
   * in its group — is killed (SIGTERM, then SIGKILL after {@link KILL_GRACE_MS}); resolves once they ended, or
   * {@link CLOSE_OUTPUTS_MS} after the SIGKILL at most (DMN-1121).
   */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#drain(
      this.#alive(() => true),
      "daemon stopping",
    );
  }

  async #drain(alive: readonly Entry[], reason: string): Promise<boolean> {
    if (!alive.length) return true;
    const { promise: late, resolve } = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => resolve(false), KILL_GRACE_MS + CLOSE_OUTPUTS_MS);
    try {
      const stopped = Promise.all(alive.map((entry) => Promise.all([entry.terminate(reason), entry.ended])));
      return await Promise.race([stopped.then(() => alive.every((entry) => !entry.groupAlive())), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The jobs with processes: running ones, finished ones whose group still has members, and replaced ones still being
   * killed.
   */
  #alive(select: (entry: Entry) => boolean): Entry[] {
    return [...this.#jobs.values(), ...this.#retiring].filter(
      (entry) => select(entry) && entry.group !== undefined && (!entry.finished || entry.groupAlive()),
    );
  }

  #log(info: JobInfo): EventLog<JobEvent, JobTopic> {
    return this.logs(`job/${info.id}`, new JobTopic(info), apply, REPLAY_EVENTS);
  }

  /** Follows the job until it finished: shell exited and both outputs closed. */
  async #follow(
    entry: Entry,
    shell: Bun.Subprocess<"ignore", "pipe", "pipe">,
    onExit: ((exit: RunExit) => void) | undefined,
  ): Promise<void> {
    const exited = shell.exited.then(() => {
      entry.shellExited = true;
    });
    await Promise.all([exited, this.#read(entry, shell.stdout, "stdout"), this.#read(entry, shell.stderr, "stderr")]);
    const code = shell.signalCode;
    const signal = code === null ? null : typeof code === "number" ? code : (constants.signals[code] ?? null);
    const exit = this.#exit(entry, code === null ? shell.exitCode : null, signal);
    onExit?.(exit);
  }

  /** Starts the run's `job` span. */
  #trace(entry: Entry, command: string): void {
    const span = tracer().startSpan("job", {
      attributes: {
        "omfp.job.id": entry.id,
        "omfp.workspace.id": entry.workspaceId,
        ...(entry.startedBy === undefined ? {} : { "omfp.thread.id": entry.startedBy }),
        ...(entry.name === undefined ? {} : { "omfp.job.name": entry.name }),
        ...(includeContent() ? { "omfp.job.command": command } : {}),
      },
    });
    this.#spans.set(entry.id, span);
  }

  /** Publishes `job_exited`, keeps the job among its workspace's finished ones and tells the listeners. */
  #exit(entry: Entry, code: number | null, signal: number | null, killed = entry.killed): RunExit {
    const endedAt = this.now();
    this.#keepFinished(entry);
    entry.log.push({ kind: "job_exited", code, signal, endedAt });
    entry.markEnded();
    if (entry.startedBy !== undefined) {
      const active = this.#active.get(entry.startedBy);
      active?.delete(entry.id);
      if (!active?.size) this.#active.delete(entry.startedBy);
    }
    const span = this.#spans.get(entry.id);
    this.#spans.delete(entry.id);
    const outcome = killed ? "killed" : code === 0 ? "exited" : "failed";
    span?.setAttributes({
      ...(code === null ? {} : { "process.exit.code": code }),
      ...(signal === null ? {} : { "omfp.job.signal": signal }),
    });
    endJobSpan(span, outcome, `exited with ${code ?? `signal ${signal}`}`);
    for (const listener of [...this.#endListeners]) listener(entry);
    const topic = entry.log.state;
    return {
      code,
      signal,
      endedAt,
      killed,
      stopReason: entry.stopReason,
      tail: topic.tail(),
      lineCount: topic.lineCount,
    };
  }

  async #read(entry: Entry, output: ReadableStream<Uint8Array>, stream: JobStream): Promise<void> {
    const lines = new LineSplitter((text) => this.#push(entry, stream, text));
    try {
      for await (const chunk of output) lines.push(chunk);
    } catch {
      // A read error ends the stream; what was read stays.
    }
    lines.finish();
  }

  #push(entry: Entry, stream: JobStream, text: string): void {
    entry.log.push({ kind: "job_output", stream, text });
    for (const listener of [...this.#outputListeners]) listener(entry, { stream, text });
  }

  /**
   * Keeps `entry` among its workspace's finished jobs, forgetting the oldest beyond {@link FINISHED_KEPT} — unless
   * processes it left still run in its group: it lingers until they end (DMN-081).
   */
  #keepFinished(entry: Entry): void {
    // A job forgotten meanwhile (replaced) stays forgotten.
    if (this.#jobs.get(entry.id) !== entry) return;
    const finished = this.#finished.get(entry.workspaceId) ?? [];
    finished.push(entry.id);
    this.#finished.set(entry.workspaceId, finished);
    while (finished.length > FINISHED_KEPT) {
      const oldest = finished.shift();
      if (oldest !== undefined) this.#lingering.add(oldest);
    }
    for (const id of this.#lingering) {
      if (this.#jobs.get(id)?.groupAlive() === true) continue;
      this.#lingering.delete(id);
      this.#jobs.delete(id);
    }
  }

  #forget(id: string): void {
    const entry = this.#jobs.get(id);
    if (entry === undefined) return;
    this.#jobs.delete(id);
    this.#lingering.delete(id);
    const finished = this.#finished.get(entry.workspaceId);
    if (finished !== undefined) {
      const at = finished.indexOf(id);
      if (at >= 0) finished.splice(at, 1);
    }
  }
}

/**
 * Cuts a byte stream into lines (DMN-080): invalid UTF-8 replaced, the line break and a `\r` before it dropped, a line
 * longer than {@link LINE_BYTES} cut into pieces (never inside a UTF-8 character).
 */
export class LineSplitter {
  #pending: Uint8Array = new Uint8Array(0);
  readonly #decoder = new TextDecoder();

  constructor(private readonly emit: (text: string) => void) {}

  push(bytes: Uint8Array): void {
    let rest = bytes;
    for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
      let line = this.#concat(rest.subarray(0, end));
      rest = rest.subarray(end + 1);
      if (line.at(-1) === 13) line = line.subarray(0, line.length - 1);
      this.#pending = new Uint8Array(0);
      this.emit(this.#decoder.decode(this.#cut(line, LINE_BYTES)));
    }
    // One byte more stays pending: it may be a `\r` whose `\n` has not arrived yet.
    this.#pending = this.#cut(this.#concat(rest), LINE_BYTES + 1);
  }

  /** The last line, without a line break. */
  finish(): void {
    if (this.#pending.length === 0) return;
    const rest = this.#cut(this.#pending, LINE_BYTES);
    this.emit(this.#decoder.decode(rest));
    this.#pending = new Uint8Array(0);
  }

  #concat(bytes: Uint8Array): Uint8Array {
    if (this.#pending.length === 0) return bytes.slice();
    const joined = new Uint8Array(this.#pending.length + bytes.length);
    joined.set(this.#pending);
    joined.set(bytes, this.#pending.length);
    return joined;
  }

  /** Emits pieces of `bytes` while it is longer than `longest`; returns the rest. */
  #cut(bytes: Uint8Array, longest: number): Uint8Array {
    let rest = bytes;
    while (rest.length > longest) {
      const end = pieceEnd(rest);
      this.emit(this.#decoder.decode(rest.subarray(0, end)));
      rest = rest.subarray(end);
    }
    return rest;
  }
}

/** Where the first piece of a too long line ends: at {@link LINE_BYTES}, or before the UTF-8 character crossing it. */
function pieceEnd(bytes: Uint8Array): number {
  const continuation = (at: number) => ((bytes[at] ?? 0) & 0xc0) === 0x80;
  let end = LINE_BYTES;
  while (end > LINE_BYTES - 3 && continuation(end)) end -= 1;
  return continuation(end) ? LINE_BYTES : end;
}
/** How a job run ended, for telemetry. */
export type JobOutcome = "exited" | "failed" | "killed";

/**
 * Counts a job run that ended `outcome` in `omfp.job.runs` (a failure also in `omfp.errors`) and ends its `job` span
 * with it, failed with `reason` (DMN-1268).
 */
export function endJobSpan(span: Span | undefined, outcome: JobOutcome, reason = "the run failed"): void {
  instruments().jobRuns.add(1, { "omfp.job.outcome": outcome });
  if (outcome === "failed") countError("job", "failed");
  if (span === undefined) return;
  span.setAttribute("omfp.job.outcome", outcome);
  endSpan(span, outcome === "failed" ? { code: "failed", message: reason } : undefined);
}
