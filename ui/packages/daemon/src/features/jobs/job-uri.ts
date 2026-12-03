/**
 * `job://` for agents (AGT-464..AGT-466), served by `agents.read`: `job://<id-or-name>` is one background job as text
 * (a status header — command, state, exit, start, duration — then its kept output lines), `job://` lists the jobs of
 * the caller's agent the daemon still holds. Reading leaves the job's end on its way to the agent (AGT-324).
 */

import type { KernelContext } from "../../kernel/context.ts";
import { RpcFailure } from "../../rpc.ts";
import { JOB_SCHEME, type UriContent } from "../agents/contract.ts";
import { backgroundState } from "./agents.ts";
import type { Job, JobEngine } from "./engine.ts";

/** What `job://` reads: the engine, and the kernel's clock. */
interface Served {
  engine: JobEngine;
  now: () => number;
}

const served = new WeakMap<KernelContext, Served>();

/** Serves `job://` from `engine` (the jobs feature). */
export function serveJobUris(k: KernelContext, engine: JobEngine, now: () => number): void {
  served.set(k, { engine, now });
}

/** `job://<rest>` read by the agent of thread `callerId`. */
export function readJob(k: KernelContext, callerId: string, rest: string): UriContent {
  const jobs = served.get(k);
  if (jobs === undefined) throw new RpcFailure("not_found", "this daemon runs no jobs");
  const ref = decodeURIComponent(rest.replace(/\/+$/, ""));
  const text =
    ref === "" ? list(jobs.engine.ofThread(callerId)) : render(jobs.engine.resolve(callerId, ref), jobs.now());
  return { text, contentType: "text/plain" };
}

/** One line per job: its URL, name, state and command. */
function list(jobs: readonly Job[]): string {
  if (jobs.length === 0) return "You have no background jobs.";
  return jobs
    .map((job) => {
      const name = job.name === undefined ? "" : ` (${job.name})`;
      return `${JOB_SCHEME}${job.id}${name}  ${outcome(job)}  ${job.log.state.job.command}`;
    })
    .join("\n");
}

/** `running`, `completed`, `failed (exit 3)`, `failed (signal 15)` or `cancelled`. */
function outcome(job: Job): string {
  const state = backgroundState(job);
  const status = job.log.state.job.status;
  if (state !== "failed" || status.state !== "exited") return state;
  return status.signal !== null && status.signal !== undefined
    ? `failed (signal ${status.signal})`
    : `failed (exit ${status.code ?? "?"})`;
}

/** The job's header, a blank line, then its kept output lines. */
function render(job: Job, now: number): string {
  const topic = job.log.state;
  const { command, startedAt, status } = topic.job;
  const ended = status.state === "exited" ? status.endedAt : undefined;
  const seconds = (((ended ?? now) - startedAt) / 1000).toFixed(1);
  const lines = topic.lines.map((line) => line.text);
  const header = [
    `${JOB_SCHEME}${job.id}${job.name === undefined ? "" : ` (${job.name})`}`,
    `command: ${command}`,
    `state: ${outcome(job)}`,
    `started: ${new Date(startedAt).toISOString()}`,
    `duration: ${seconds}s${ended === undefined ? " so far" : ""}`,
    `output: ${lines.length} line(s)${topic.dropped > 0 ? `, ${topic.dropped} earlier line(s) no longer kept` : ""}`,
  ];
  return [...header, "", ...lines].join("\n");
}
