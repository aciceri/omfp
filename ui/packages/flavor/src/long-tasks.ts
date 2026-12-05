/**
 * The default flavor's guidance for reporting on long tasks (AGT-510), contributed alongside custom agent context.
 */

import type { Context } from "../../daemon/src/workspace/api.ts";

const NAME = "flavor-long-tasks";
const PROMPT = [
  "# Long tasks",
  "",
  "- If a task will take more than a few minutes, say up front what will run and give a rough time estimate.",
  "- For a running background job, use `job_progress { id, percent?, etaSeconds?, note? }` when available.",
  "  Report progress without waiting to be asked, and update the estimate when it changes. Each report replaces the",
  "  previous one: use `etaSeconds` for remaining seconds and omit percent or ETA when you cannot estimate it.",
  "- Once, when the long task finishes, notify the user with `agents.notify` through `omfp_call`; never use it for progress.",
].join("\n");

/** The long-task guidance part; workspace hosts only. */
export const longTasksPlugin = {
  name: NAME,
  inject: ["omfp"],
  apply(ctx: Context): void {
    ctx.agents.context({ prompt: PROMPT }, NAME);
  },
};
