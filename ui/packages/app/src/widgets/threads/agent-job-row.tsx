/**
 * The background commands of the threads' agents in the left column (UI-1070..UI-1072): one transient row each under
 * its thread, nested a level deeper, after its children: the kit's thread row with its state mark, a terminal icon,
 * its name then its command (UI-1076; the command whole in its tooltip) and how long it has run, or once it ended its outcome (`exit 1`). Pressing it
 * selects the thread and reveals `omfp:background` opening the job's row (`OPEN_BACKGROUND_JOB`), which scrolls the
 * chat to its card.
 */

import { Icon, type MarkState, ThreadRow } from "@omfp/kit";
import type { ThreadSummary } from "@omfp/protocol";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { OPEN_BACKGROUND_JOB, REVEAL_WIDGET, useHost, useThreadActions, useTickingClock } from "../../sdk/index.ts";
import { strings } from "../../strings/index.ts";
import {
  type AgentJobRow,
  agentJobElapsed,
  agentJobRows,
  NO_AGENT_JOBS,
  nextAgentJobExpiry,
  observeAgentJobs,
} from "../../vm/agent-jobs.ts";
import { jobProgressLabel } from "../../vm/job-progress.ts";
import { formatDuration } from "../../vm/tool.ts";

const text = strings.shell.threads.agentJob;

/**
 * The rows of the agents' jobs by thread id (UI-1070, UI-1071), on the window's monotonic clock (UI-681): the column
 * renders again when a finished row's time is over.
 */
export function useAgentJobs(
  threads: readonly ThreadSummary[],
  selected: string | undefined,
): ReadonlyMap<string, readonly AgentJobRow[]> {
  const seen = useRef(NO_AGENT_JOBS);
  const [expiries, setExpiries] = useState(0);
  seen.current = observeAgentJobs(seen.current, threads, selected, performance.now());
  const current = seen.current;
  const expiry = nextAgentJobExpiry(current);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a timer that fired before the row's time was over arms again.
  useEffect(() => {
    if (expiry === undefined) {
      return undefined;
    }
    const timer = setTimeout(() => setExpiries((count) => count + 1), Math.max(0, expiry - performance.now()));
    return () => clearTimeout(timer);
  }, [expiry, expiries]);
  return useMemo(() => agentJobRows(current), [current]);
}

/** The state mark of a job's row. */
function mark(state: AgentJobRow["state"]): MarkState {
  switch (state) {
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "cancelled":
      return "idle";
    default:
      return "running";
  }
}

export function AgentJobItem({ job, depth }: { job: AgentJobRow; depth: number }): ReactNode {
  const host = useHost();
  const actions = useThreadActions();
  const now = useTickingClock(job.state === "running" ? Infinity : undefined);
  const progress = jobProgressLabel(job.progress, now);
  const note = job.progress?.note;
  const state = mark(job.state);
  const open = () => {
    actions.select(job.threadId);
    const nonce = Date.now();
    host.window.set(OPEN_BACKGROUND_JOB, { threadId: job.threadId, jobId: job.jobId, nonce });
    host.window.set(REVEAL_WIDGET, { reference: "omfp:background", nonce });
  };
  return (
    <ThreadRow
      className="omfp-threads__job"
      state={state}
      stateLabel={text.state[job.state]}
      title={
        <>
          <Icon name="terminal" className="omfp-threads__job-icon" />
          {job.name !== undefined && (
            <span className="omfp-threads__job-name" data-testid="agent-job-name">
              {job.name}
            </span>
          )}
          <span className="omfp-threads__job-command" data-testid="agent-job-command">
            {job.command}
          </span>
        </>
      }
      meta={
        <span className="omfp-threads__job-meta">
          <span data-testid="agent-job-meta">
            {job.state === "running"
              ? formatDuration(agentJobElapsed(job, performance.now()))
              : text.outcome(job.state, job.exitCode)}
          </span>
          {progress !== undefined && (
            <span className="omfp-job-progress" data-testid="agent-job-progress">
              {progress}
            </span>
          )}
        </span>
      }
      depth={depth}
      onSelect={open}
      selectProps={{
        title: note === undefined ? job.command : `${job.command}\n${note}`,
        "aria-description": note,
        "data-testid": "agent-job-open",
      }}
      data-testid="agent-job"
      data-job-id={job.jobId}
      data-thread-id={job.threadId}
    />
  );
}
