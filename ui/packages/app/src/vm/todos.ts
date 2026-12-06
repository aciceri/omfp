/** The `omfp:todos` widget (UI-1264): the thread's todo list from its state (`todo_phases`, PRT-057), as data. */

import type { ThreadState } from "@omfp/core";
import { strings } from "../strings/index.ts";

const text = strings.shell.todos;

/** One task with omp's status (`pending`, `in_progress`, `completed`, `abandoned`). */
export interface TodoRow {
  readonly content: string;
  readonly status: string;
  /** The status in words, for assistive technology. */
  readonly statusLabel: string;
}

export interface TodoPhaseView {
  readonly name: string;
  readonly tasks: readonly TodoRow[];
  /** `completed / all` of the phase, abandoned tasks left out. */
  readonly progress: string;
}

export interface TodosView {
  readonly phases: readonly TodoPhaseView[];
  /** `completed / all` over every phase; `undefined` without tasks. */
  readonly progress: string | undefined;
}

/** `completed / counted` of `tasks`, abandoned ones not counted. */
function progress(tasks: readonly { status: string }[]): string {
  const counted = tasks.filter((task) => task.status !== "abandoned");
  return `${counted.filter((task) => task.status === "completed").length}/${counted.length}`;
}

export function todosView(state: Pick<ThreadState, "todo_phases">): TodosView {
  const phases = state.todo_phases
    .filter((phase) => phase.tasks.length > 0)
    .map((phase) => ({
      name: phase.name,
      tasks: phase.tasks.map((task) => ({
        content: task.content,
        status: task.status,
        statusLabel: text.taskStatus[task.status] ?? task.status,
      })),
      progress: progress(phase.tasks),
    }));
  const tasks = phases.flatMap((phase) => phase.tasks);
  return {
    phases,
    progress: tasks.length === 0 ? undefined : progress(tasks),
  };
}
