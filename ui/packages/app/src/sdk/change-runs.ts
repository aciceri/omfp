/**
 * When the selected thread's agent may have changed files (UI-080, UI-110): the end of each of its `edit`, `write` and
 * `bash` runs, what `omfp:changes` and a followed file read again on.
 */

import { useThread, useWindowState } from "./hooks.ts";
import { SELECTED_THREAD } from "./keys.ts";

/** Tools whose end may have changed files. */
const CHANGE_TOOLS: Readonly<Record<string, true>> = { edit: true, write: true, bash: true };

/** The ids of the thread's ended `edit`, `write` and `bash` runs: it changes each time one of them ends. */
export function changeRunsKey(
  tools: readonly { readonly tool_name: string; readonly tool_call_id: string; readonly status: string }[] | undefined,
): string {
  return (tools ?? [])
    .filter(
      (run) => Object.hasOwn(CHANGE_TOOLS, run.tool_name) && (run.status === "succeeded" || run.status === "failed"),
    )
    .map((run) => run.tool_call_id)
    .join(" ");
}

/** The {@link changeRunsKey} of the window's selected thread, following its topic; `""` without `follow`. */
export function useChangeRuns(follow = true): string {
  const [selected] = useWindowState(SELECTED_THREAD);
  return changeRunsKey(useThread(follow ? selected : undefined)?.state.tools);
}
