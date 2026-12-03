/** L1: the background commands of the left column (UI-1070, UI-1071) on a clock the test drives. */

import { describe, expect, test } from "bun:test";
import type { AgentJob, ThreadSummary } from "@omfp/protocol";
import {
  agentJobElapsed,
  agentJobRows,
  FINISHED_SHOWN_MS,
  NO_AGENT_JOBS,
  nextAgentJobExpiry,
  observeAgentJobs,
  type SeenAgentJobs,
} from "../../src/vm/agent-jobs.ts";
import { thread } from "../support/fixtures.ts";

const running = (jobId: string): AgentJob => ({ jobId, command: `make ${jobId}`, state: "running", exitCode: null });
const ended = (jobId: string, state: AgentJob["state"], exitCode: number | null): AgentJob => ({
  ...running(jobId),
  state,
  exitCode,
});
/** Thread `id` with its agent's jobs. */
const withJobs = (id: string, ...agentJobs: AgentJob[]): ThreadSummary =>
  thread(id, id, "w", agentJobs.length === 0 ? {} : { agentJobs });
/** Each row as `[jobId, state, exitCode, pinned]`, by thread. */
const shown = (seen: SeenAgentJobs) =>
  [...agentJobRows(seen)].map(([threadId, rows]) => [
    threadId,
    rows.map((row) => [row.jobId, row.state, row.exitCode, row.pinned]),
  ]);

describe("background commands of the column", () => {
  // spec: UI-1076
  test("a row carries the job's name when its agent gave one", () => {
    const named: AgentJob = { ...running("j1"), name: "dev server" };
    const seen = observeAgentJobs(NO_AGENT_JOBS, [withJobs("a", named, running("j2"))], undefined, 0);
    expect(
      agentJobRows(seen)
        .get("a")
        ?.map((row) => [row.name, row.command]),
    ).toEqual([
      ["dev server", "make j1"],
      [undefined, "make j2"],
    ]);
  });

  // spec: UI-1070
  test("running jobs get a row each, in the order the window saw them start, timed from then", () => {
    let seen = observeAgentJobs(NO_AGENT_JOBS, [withJobs("a", running("j1")), withJobs("b")], undefined, 100);
    seen = observeAgentJobs(seen, [withJobs("a", running("j1"), running("j2")), withJobs("b")], undefined, 400);
    expect(shown(seen)).toEqual([
      [
        "a",
        [
          ["j1", "running", null, false],
          ["j2", "running", null, false],
        ],
      ],
    ]);
    const [first, second] = agentJobRows(seen).get("a") ?? [];
    expect(first === undefined ? undefined : agentJobElapsed(first, 1_100)).toBe(1_000);
    expect(second === undefined ? undefined : agentJobElapsed(second, 1_100)).toBe(700);
    // Never below zero, whatever the clock reads (UI-680).
    expect(second === undefined ? undefined : agentJobElapsed(second, 0)).toBe(0);
    expect(nextAgentJobExpiry(seen)).toBeUndefined();
    // Nothing new: the same object.
    expect(observeAgentJobs(seen, [withJobs("a", running("j1"), running("j2")), withJobs("b")], undefined, 900)).toBe(
      seen,
    );
  });

  // spec: UI-1071
  test("a finished job shows its outcome for a while, then goes; it keeps its time", () => {
    let seen = observeAgentJobs(NO_AGENT_JOBS, [withJobs("a", running("j1"))], undefined, 0);
    seen = observeAgentJobs(seen, [withJobs("a", ended("j1", "completed", 0))], undefined, 2_000);
    expect(shown(seen)).toEqual([["a", [["j1", "completed", 0, false]]]]);
    const [row] = agentJobRows(seen).get("a") ?? [];
    expect(row === undefined ? undefined : agentJobElapsed(row, 5_000)).toBe(2_000);
    expect(nextAgentJobExpiry(seen)).toBe(2_000 + FINISHED_SHOWN_MS);
    const still = observeAgentJobs(
      seen,
      [withJobs("a", ended("j1", "completed", 0))],
      undefined,
      2_000 + FINISHED_SHOWN_MS - 1,
    );
    expect(shown(still)).toEqual([["a", [["j1", "completed", 0, false]]]]);
    seen = observeAgentJobs(still, [withJobs("a", ended("j1", "completed", 0))], undefined, 2_000 + FINISHED_SHOWN_MS);
    expect(shown(seen)).toEqual([]);
    // Still listed by the daemon, it does not come back.
    expect(shown(observeAgentJobs(seen, [withJobs("a", ended("j1", "completed", 0))], undefined, 60_000))).toEqual([]);
  });

  // spec: UI-1071
  test("a failed job stays until its thread is selected; one failing on the selected thread goes in time", () => {
    let seen = observeAgentJobs(NO_AGENT_JOBS, [withJobs("a", running("j1")), withJobs("b", running("j2"))], "b", 0);
    const failed = [withJobs("a", ended("j1", "failed", 2)), withJobs("b", ended("j2", "failed", null))];
    seen = observeAgentJobs(seen, failed, "b", 1_000);
    expect(shown(seen)).toEqual([
      ["a", [["j1", "failed", 2, true]]],
      ["b", [["j2", "failed", null, false]]],
    ]);
    seen = observeAgentJobs(seen, failed, "b", 60_000);
    expect(shown(seen)).toEqual([["a", [["j1", "failed", 2, true]]]]);
    expect(nextAgentJobExpiry(seen)).toBeUndefined();
    // Opening its thread long after: it goes at once.
    seen = observeAgentJobs(seen, failed, "a", 61_000);
    expect(shown(seen)).toEqual([]);
  });

  // spec: UI-1071
  test("a stopped job is no failure; a job seen only ended shows on a known thread, not on the first look", () => {
    let seen = observeAgentJobs(
      NO_AGENT_JOBS,
      [withJobs("a", ended("old", "failed", 1)), withJobs("b", running("j2"))],
      undefined,
      0,
    );
    expect(shown(seen)).toEqual([["b", [["j2", "running", null, false]]]]);
    seen = observeAgentJobs(
      seen,
      [
        withJobs("a", ended("old", "failed", 1), ended("quick", "completed", 0)),
        withJobs("b", ended("j2", "cancelled", null)),
      ],
      undefined,
      500,
    );
    expect(shown(seen)).toEqual([
      ["b", [["j2", "cancelled", null, false]]],
      ["a", [["quick", "completed", 0, false]]],
    ]);
  });

  // spec: UI-1071
  test("a running job that leaves the summary, or a deleted thread's job, goes at once", () => {
    let seen = observeAgentJobs(
      NO_AGENT_JOBS,
      [withJobs("a", running("j1")), withJobs("b", running("j2"))],
      undefined,
      0,
    );
    seen = observeAgentJobs(seen, [withJobs("a"), withJobs("b", ended("j2", "failed", 1))], undefined, 100);
    expect(shown(seen)).toEqual([["b", [["j2", "failed", 1, true]]]]);
    seen = observeAgentJobs(seen, [withJobs("a")], undefined, 200);
    expect(shown(seen)).toEqual([]);
  });
});
