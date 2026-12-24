/** Scheduling decisions always precede the effects they revoke (AGT-533..534). */
import {
  type SwarmControl,
  type SwarmDelegation,
  type SwarmJob,
  SwarmTask,
  SwarmView,
  validTasks,
} from "@omfp/protocol";
import { RpcFailure } from "../rpc.ts";
import { change, current, holds, pending, type Ticket, terminal } from "./schedule.ts";

export function control(run: SwarmView, request: SwarmControl) {
  if (request.runId !== run.runId)
    throw new RpcFailure("not_found", "This run is unavailable. Nothing changed. Refresh the list.");
  if (run.received && request.action !== "stop")
    throw new RpcFailure(
      "unauthorized",
      "A peer owns the conversation. Only stop is available here. Send guidance from the originating run.",
    );
  if (request.action === "inspect") {
    const entry = run.publication;
    if (entry?.kind !== "unconfirmed")
      throw new RpcFailure("conflict", "Only an unconfirmed push needs inspection. Nothing was sent. Refresh the run.");
    return SwarmView({ ...run, revision: run.revision + 1, publication: { ...entry, kind: "sending" } });
  }
  if (run.mode === "stopped") {
    if (request.action === "stop") return run;
    throw new RpcFailure("conflict", "A stopped run cannot dispatch again. Start a new run for unfinished work.");
  }
  switch (request.action) {
    case "extend": {
      if (run.revision !== request.revision)
        throw new RpcFailure("conflict", "The run changed. Its allowance stayed the same. Refresh before raising it.");
      if (!run.budget || request.limit <= run.budget.limit)
        throw new RpcFailure(
          "bad_request",
          "The new limit must be higher than this run's existing allowance. Nothing changed. Check the amount and unit.",
        );
      const jobs = run.jobs.map((job) =>
        job.step.kind === "blocked" && job.step.reason === "budget"
          ? { ...job, step: { kind: "queued", ...(job.step.at && { at: job.step.at }) } }
          : job,
      );
      return SwarmView({ ...run, revision: run.revision + 1, budget: { ...run.budget, limit: request.limit }, jobs });
    }
    case "steer": {
      if (run.revision !== request.revision)
        throw new RpcFailure(
          "conflict",
          "This run changed. Your message was not queued. Refresh before sending again.",
        );
      const job = run.jobs.find((j) => j.task.id === request.taskId);
      if (!job || terminal(job.step) || job.step.kind === "stopping" || job.step.kind === "uncertain")
        throw new RpcFailure(
          "conflict",
          "Only an open task can take guidance. Nothing was queued. Check its current outcome.",
        );
      if (job.note)
        throw new RpcFailure(
          "conflict",
          "One instruction is already queued. Wait until it is received before sending another.",
        );
      const step =
        job.step.kind === "blocked" && job.step.reason === "question" && job.step.at
          ? ({ kind: "queued", at: job.step.at } as const)
          : job.step;
      return change(
        run,
        run.jobs.map((j) => (j === job ? { ...j, step, note: request.text } : j)),
      );
    }
    case "pause":
      return run.mode === "paused" ? run : change(run, run.jobs, "paused");
    case "resume": {
      const jobs = run.jobs.map((job): SwarmJob => {
        const { step } = job;
        if (step.kind !== "blocked" || step.reason === "question" || step.reason === "budget") return job;
        return { ...job, step: { kind: "queued", ...(step.at && { at: step.at }) } };
      });
      return run.mode === "running" && jobs.every((j, i) => j === run.jobs[i]) ? run : change(run, jobs, "running");
    }
    case "stop":
      return change(run, run.jobs.map(stop), "stopped");
    case "stop_branch": {
      if (!run.jobs.find((j) => j.task.id === request.taskId)?.task.parent)
        throw new RpcFailure("bad_request", "Choose a child branch. Nothing stopped. Use stop for the whole run.");
      const branch = new Set([request.taskId]);
      const jobs = run.jobs.map((job) => {
        if (job.task.parent && branch.has(job.task.parent)) branch.add(job.task.id);
        return branch.has(job.task.id) ? stop(job) : job;
      });
      return jobs.every((j, i) => j === run.jobs[i]) ? run : change(run, jobs);
    }
  }
}

function stop(job: SwarmJob): SwarmJob {
  const { step } = job;
  if (terminal(step) || step.kind === "stopping") return job;
  if (holds(step) && step.at) return { ...job, step: { kind: "stopping", at: step.at } };
  return { ...job, step: { kind: "stopped", ...(step.at && { at: step.at }) } };
}

export function acknowledgeStop(run: SwarmView, threadId: string, attempt: number) {
  const stopped = run.jobs.find(
    (j) => j.step.kind === "stopping" && j.step.at.threadId === threadId && j.attempt === attempt,
  );
  if (!stopped?.step.at) return run;
  const at = stopped.step.at;
  return change(
    run,
    run.jobs.map((j) => (j === stopped ? { ...j, step: { kind: "stopped", at } } : j)),
  );
}

/** A restarted owner may query a durable peer's receipt. A local process disappearing proves nothing about its effects. */
export function recover(run: SwarmView, queryable: (member: string) => boolean) {
  const jobs = run.jobs.map((job): SwarmJob => {
    const { step } = job;
    return step.kind === "working" && !queryable(step.at.member)
      ? { ...job, step: { kind: "uncertain", at: step.at, reason: "interrupted" } }
      : job;
  });
  return jobs.every((j, i) => j === run.jobs[i]) ? run : change(run, jobs);
}

export function delegate(run: SwarmView, ticket: Ticket, request: SwarmDelegation, now: number) {
  if (!current(run, ticket) || now >= ticket.until)
    throw new RpcFailure("conflict", "Only the active attempt can add work. No tasks were started. Refresh the run.");
  const jobs = [...run.jobs];
  const submitted = new Set<string>();
  for (const item of request.tasks) {
    const task = SwarmTask({ ...item, parent: ticket.id });
    const same = jobs.find((j) => j.task.id === task.id);
    if (submitted.has(task.id) || (same && JSON.stringify(same.task) !== JSON.stringify(task)))
      throw new RpcFailure(
        "conflict",
        "A task ID is repeated or already names different work. The batch was refused. Choose unique IDs.",
      );
    if (!same) jobs.push(pending(task));
    submitted.add(task.id);
  }
  if (jobs.length === run.jobs.length) return run;
  if (
    !validTasks(
      jobs.map((j) => j.task),
      run.depth,
      run.pool,
      run.target,
    )
  )
    throw new RpcFailure(
      "bad_request",
      "The batch exceeds this run's depth, pool or task bounds, or needs a missing sibling. No task was added. Check the plan.",
    );
  return change(run, jobs);
}
