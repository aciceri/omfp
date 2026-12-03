/**
 * What a workspace host runs for the kernel besides methods (#396): the `tool/before` hooks, asked in registration
 * order until one decides, and the runs of jobs declared with a `run` function. A run starts on `workspace.job_run`
 * and answers at once, since it may last (a service): its lines and its end come as notices, and it ends when stopped
 * (`workspace.job_stop`) or when its job is disposed, by aborting its signal. An aborted run is reported ended at
 * once; whatever its code does afterwards is ignored.
 */

import type { JobEnded, JobOutput, JobRun, ToolCall, ToolDecision } from "../contracts.ts";
import { RpcFailure } from "../rpc.ts";
import { describeError } from "./errors.ts";
import type { Declarations } from "./registry.ts";

/** Asks the `tool/before` hooks about `call`; `"allow"` when none decides. A hook that throws or answers something
 * else than a decision fails the call with `hook_failed`, naming its origin. */
export async function decideTool(declarations: Declarations, call: ToolCall): Promise<ToolDecision> {
  for (const [, { value: hook, origin }] of declarations.toolHooks.live()) {
    let decision: unknown;
    try {
      decision = await hook(call);
    } catch (error) {
      throw new RpcFailure("hook_failed", `tool/before hook of ${origin}: ${describeError(error)}`);
    }
    if (decision === undefined || decision === null) continue;
    if (isDecision(decision)) return decision;
    throw new RpcFailure("hook_failed", `tool/before hook of ${origin} answered ${Bun.inspect(decision)}`);
  }
  return "allow";
}

function isDecision(value: unknown): value is ToolDecision {
  if (value === "allow" || value === "deny") return true;
  return typeof value === "object" && value !== null && "ask" in value && typeof value.ask === "string";
}

/** The runs of `run` jobs. */
export class JobRuns {
  private readonly running = new Map<string, AbortController>();

  constructor(
    private readonly declarations: Declarations,
    private readonly output: (output: JobOutput) => void,
    private readonly ended: (ended: JobEnded) => void,
  ) {}

  /** Starts job `name` as run `runId`. */
  start({ name, runId }: JobRun): null {
    const job = this.declarations.jobs.get(name)?.value;
    if (job?.run === undefined) throw new RpcFailure("not_found", `no job ${name} with a run function`);
    if (this.running.has(runId)) throw new RpcFailure("conflict", `run ${runId} is already running`);
    const run = job.run;
    const controller = new AbortController();
    this.running.set(runId, controller);
    job.runs.add(controller);
    let done = false;
    const end = (ended: JobEnded) => {
      if (done) return;
      done = true;
      this.running.delete(runId);
      job.runs.delete(controller);
      this.ended(ended);
    };
    controller.signal.addEventListener("abort", () => end({ runId, error: "aborted" }), { once: true });
    const log = (text: string) => {
      if (!done) this.output({ runId, text: String(text) });
    };
    Promise.resolve()
      .then(() => run({ signal: controller.signal, log }))
      .then(
        (value) => end({ runId, result: Bun.inspect(value) }),
        (error: unknown) => end({ runId, error: describeError(error) }),
      );
    return null;
  }

  /** Aborts run `runId`, if it still runs. */
  stop(runId: string): null {
    this.running.get(runId)?.abort();
    return null;
  }
}
