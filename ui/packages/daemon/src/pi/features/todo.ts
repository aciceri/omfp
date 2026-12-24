/**
 * The agent's todo list (AGT-400..AGT-403): omp's `todo` tool ported to pi, same name, parameters and result
 * `details` (`{ op, phases: [{ name, tasks: [{ content, status }] }], storage, completedTasks? }`), so the app's todo
 * card and `omfp:todos` (thread state `todo_phases`, which `@omfp/core` reads from the last state-changing `todo`
 * result) render it unchanged. The list lives in the session: each successful change is a `todo` tool result on the
 * branch, so a resumed host, a navigation or a fork reads it back from there. When a run is about to settle with open
 * tasks, the agent gets one reminder per run (a hidden custom message `todo_reminder` that continues the run), unless
 * work it started still runs in the background (AGT-520): a job (`jobs.agent_running`) or a `task` subagent whose
 * result has yet to reach it (`subagents.running`), whose ends reach it as messages; reminded then, it would block the
 * thread in `task_wait` or `job_wait` just to keep its turn.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isObject } from "@omfp/core";
import { type Static, Type } from "typebox";
import { type RunningChildren, SubagentKernelMethods } from "../../agent/subagents.ts";
import { AGENT_JOBS, type AgentJobIds } from "../../features/jobs/contract.ts";
import type { ThreadFeature, ThreadHostContext } from "../feature.ts";

export type TodoStatus = "pending" | "in_progress" | "completed" | "abandoned";
export type TodoOp = "init" | "start" | "done" | "rm" | "drop" | "append" | "view";

export interface TodoItem {
  content: string;
  status: TodoStatus;
}

export interface TodoPhase {
  name: string;
  tasks: TodoItem[];
}

/** A task that became complete in a change. */
export interface TodoCompletion {
  phase: string;
  content: string;
}

/** The `details` of a `todo` result: omp's `TodoToolDetails`. */
export interface TodoDetails {
  op?: TodoOp;
  phases: TodoPhase[];
  storage: "session" | "memory";
  completedTasks?: TodoCompletion[];
}

/** The custom message type of the reminder about open tasks. */
export const TODO_REMINDER = "todo_reminder";

/** omp's phase of a list given without one. */
const DEFAULT_PHASE = "Tasks";

const parameters = Type.Object({
  op: Type.Union(
    [
      Type.Literal("init"),
      Type.Literal("start"),
      Type.Literal("done"),
      Type.Literal("rm"),
      Type.Literal("drop"),
      Type.Literal("append"),
      Type.Literal("view"),
    ],
    { description: "The operation." },
  ),
  list: Type.Optional(
    Type.Array(Type.Object({ phase: Type.String(), items: Type.Array(Type.String(), { minItems: 1 }) }), {
      description: "phases for init",
    }),
  ),
  task: Type.Optional(
    Type.Union([Type.String(), Type.Array(Type.String())], {
      description: "verbatim task content; array targets several (not start)",
    }),
  ),
  phase: Type.Optional(Type.String()),
  items: Type.Optional(Type.Array(Type.String(), { description: "tasks for flat init or append" })),
});

type TodoParams = Static<typeof parameters>;

const DESCRIPTION = [
  "Tracks a phased todo list the user sees. `todo` NEVER takes a turn of its own: call it in the same response as",
  "your next real tool call (`init` beside the first read or action, `done`/`start` beside the next action).",
  "Params: `op` plus `list`, `items`, `task`, `phase` only (no `tasks` field). Examples:",
  '- `{"op":"init","list":[{"phase":"Investigate","items":["Read config","Reproduce bug"]},{"phase":"Fix","items":["Patch parser"]}]}`',
  '- `{"op":"init","items":["Read config","Patch parser"]}`',
  '- `{"op":"done","task":"Read config"}`',
  "Tasks are identified by verbatim content, NEVER generated ids (task-1). Unique, stable task and phase names;",
  "lost the text: `view`, NEVER guess.",
  "`append` requires `items`; without `phase` it uses the in-progress task's phase, else the last phase, else a new",
  "`Tasks` phase. `rm` and `drop` (abandon) take `task`, `items` or a whole `phase`.",
  "Before work, `init` for 3+ steps, requested task sets, or new instructions; list EVERY user item separately.",
  "After a change, with nothing in progress the earliest pending task starts (phase order); only one task is in",
  "progress. Mark tasks done immediately; follow phase order.",
].join("\n");

const INIT_SHAPE_HINT =
  'init wants list: [{"phase": "Name", "items": ["task", ...]}] or flat items: ["task", ...] (JSON arrays, not strings)';

function clonePhases(phases: readonly TodoPhase[]): TodoPhase[] {
  return phases.map((phase) => ({ name: phase.name, tasks: phase.tasks.map((task) => ({ ...task })) }));
}

const STATUSES: readonly string[] = ["pending", "in_progress", "completed", "abandoned"];

function isTodoPhase(value: unknown): value is TodoPhase {
  if (!isObject(value) || typeof value.name !== "string" || !Array.isArray(value.tasks)) return false;
  return value.tasks.every(
    (task) =>
      isObject(task) &&
      typeof task.content === "string" &&
      // omp's legacy `blocked` reads as `pending` below.
      (STATUSES.includes(String(task.status)) || task.status === "blocked"),
  );
}

/** The list the branch of `manager` holds: its last successful, state-changing `todo` result's phases. */
export function branchPhases(manager: ExtensionContext["sessionManager"]): TodoPhase[] {
  const branch = manager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type !== "message") continue;
    const message = entry.message;
    if (message.role !== "toolResult" || message.toolName !== "todo" || message.isError) continue;
    const details: unknown = message.details;
    if (!isObject(details) || details.op === "view") continue;
    const phases = details.phases;
    if (!Array.isArray(phases) || !phases.every(isTodoPhase)) continue;
    return phases.map((phase) => ({
      name: phase.name,
      tasks: phase.tasks.map((task) => ({
        content: task.content,
        status: (task.status as string) === "blocked" ? "pending" : task.status,
      })),
    }));
  }
  return [];
}

// ---------------------------------------------------------------------------------------------------------------------
// Targets: a `task` string that names no task verbatim may list several ("a; b", "a, b", one per line).

const TASK_LIST_DELIMITERS: readonly { pattern: RegExp; partial: boolean }[] = [
  { pattern: /\r?\n/, partial: true },
  { pattern: /;/, partial: true },
  { pattern: /,/, partial: true },
  { pattern: /\s+/, partial: false },
  { pattern: /[\s,;]+/, partial: false },
];

const QUOTED_TASK = /^(["'`])(.*)\1$/s;

function splitTaskList(content: string, known: ReadonlySet<string>): string[] {
  if (known.has(content)) return [content];
  let partial: string[] | undefined;
  for (const delimiter of TASK_LIST_DELIMITERS) {
    const parts = content
      .split(delimiter.pattern)
      .map((part) => {
        const trimmed = part.trim();
        return QUOTED_TASK.exec(trimmed)?.[2]?.trim() ?? trimmed;
      })
      .filter((part) => part.length > 0);
    const named = parts.filter((part) => known.has(part)).length;
    if (named > 0 && named === parts.length) return parts;
    if (partial === undefined && delimiter.partial && named > 0 && parts.length > 1) partial = parts;
  }
  return partial ?? [content];
}

function taskTargets(phases: readonly TodoPhase[], task: string | readonly string[] | undefined): string[] {
  if (task === undefined || task === "") return [];
  const known = new Set(phases.flatMap((phase) => phase.tasks.map((item) => item.content)));
  return (typeof task === "string" ? [task] : task).flatMap((content) => splitTaskList(content, known));
}

/** The tasks `done`/`drop`/`rm` name: `task`, else `items`. */
function namedContents(phases: readonly TodoPhase[], params: TodoParams): string[] {
  const contents = taskTargets(phases, params.task);
  return contents.length > 0 ? contents : (params.items ?? []);
}

function findTask(phases: TodoPhase[], content: string): { task: TodoItem; phase: TodoPhase } | undefined {
  for (const phase of phases) {
    const task = phase.tasks.find((candidate) => candidate.content === content);
    if (task !== undefined) return { task, phase };
  }
  return undefined;
}

function resolveTask(phases: TodoPhase[], content: string | undefined, errors: string[]) {
  if (content === undefined || content === "") {
    errors.push("Missing task content");
    return undefined;
  }
  const hit = findTask(phases, content);
  if (hit !== undefined) return hit;
  if (/^task-\d+$/.test(content)) {
    errors.push(
      `Task "${content}" not found. Tasks are referenced by content, not by IDs — pass the task's full text from the previous result.`,
    );
  } else {
    const total = phases.reduce((sum, phase) => sum + phase.tasks.length, 0);
    const hint = total === 0 ? " (todo list is empty — was it replaced or not yet created?)" : "";
    errors.push(`Task "${content}" not found${hint}`);
  }
  return undefined;
}

function resolvePhase(phases: TodoPhase[], name: string, errors: string[]): TodoPhase | undefined {
  const phase = phases.find((candidate) => candidate.name === name);
  if (phase === undefined) errors.push(`Phase "${name}" not found`);
  return phase;
}

function targetTasks(phases: TodoPhase[], params: TodoParams, errors: string[]): TodoItem[] {
  const contents = namedContents(phases, params);
  if (contents.length > 0) return contents.flatMap((content) => resolveTask(phases, content, errors)?.task ?? []);
  if (params.phase !== undefined && params.phase !== "") {
    return [...(resolvePhase(phases, params.phase, errors)?.tasks ?? [])];
  }
  errors.push(`${params.op} needs a task, items or a phase`);
  return [];
}

/** Whether a task entry is a JSON object or array rather than task text (a model's misplaced phase object). */
function isEncodedContainer(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null;
  } catch {
    return false;
  }
}

function rejectNonText(items: readonly string[], errors: string[]): boolean {
  let rejected = false;
  for (const content of items) {
    if (!isEncodedContainer(content)) continue;
    const preview = content.length > 80 ? `${content.slice(0, 80)}…` : content;
    errors.push(
      `Task entries must be plain strings, got ${preview}; group tasks into phases with list: [{phase, items: [...]}]`,
    );
    rejected = true;
  }
  return rejected;
}

// ---------------------------------------------------------------------------------------------------------------------
// Operations

function initPhases(params: TodoParams, errors: string[]): TodoPhase[] {
  // Models often flatten a one-phase init into `{ op: "init", items }`, and fill unused params with `[]`.
  const flat =
    params.items !== undefined && params.items.length > 0
      ? [{ phase: params.phase ?? "", items: params.items }]
      : undefined;
  const list = params.list !== undefined && params.list.length > 0 ? params.list : (flat ?? params.list);
  if (list === undefined) {
    errors.push(`Missing list for init operation; ${INIT_SHAPE_HINT}`);
    return [];
  }
  const phases: TodoPhase[] = [];
  const seenPhases = new Set<string>();
  const seenTasks = new Set<string>();
  for (const entry of list) {
    const name = entry.phase || DEFAULT_PHASE;
    if (seenPhases.has(name)) errors.push(`Duplicate phase "${name}" in init list`);
    seenPhases.add(name);
    if (rejectNonText(entry.items, errors)) continue;
    const tasks: TodoItem[] = [];
    for (const content of entry.items) {
      if (seenTasks.has(content)) errors.push(`Duplicate task "${content}" in init list`);
      seenTasks.add(content);
      tasks.push({ content, status: "pending" });
    }
    phases.push({ name, tasks });
  }
  return phases;
}

/** The in-progress task, else the first pending one. */
function nextActionable(phases: readonly TodoPhase[]): TodoItem | undefined {
  let firstPending: TodoItem | undefined;
  for (const phase of phases) {
    for (const task of phase.tasks) {
      if (task.status === "in_progress") return task;
      if (firstPending === undefined && task.status === "pending") firstPending = task;
    }
  }
  return firstPending;
}

function appendItems(phases: TodoPhase[], params: TodoParams, errors: string[]): TodoPhase[] {
  if (params.phase === "") {
    errors.push("Missing phase name for append operation");
    return phases;
  }
  const items = params.items ?? [];
  if (items.length === 0) {
    errors.push("Missing items for append operation");
    return phases;
  }
  if (rejectNonText(items, errors)) return phases;
  // The whole batch is checked first: a failing call reports every duplicate and changes nothing.
  const seen = new Set<string>();
  for (const content of items) {
    if (seen.has(content) || findTask(phases, content) !== undefined) errors.push(`Task "${content}" already exists`);
    seen.add(content);
  }
  if (errors.length > 0) return phases;
  const active = params.phase === undefined ? nextActionable(phases) : undefined;
  const name =
    params.phase ??
    (active !== undefined ? phases.find((phase) => phase.tasks.includes(active))?.name : phases.at(-1)?.name) ??
    DEFAULT_PHASE;
  let phase = phases.find((candidate) => candidate.name === name);
  if (phase === undefined) {
    phase = { name, tasks: [] };
    phases.push(phase);
  }
  for (const content of items) phase.tasks.push({ content, status: "pending" });
  return phases;
}

function removeTasks(phases: TodoPhase[], params: TodoParams, errors: string[]): TodoPhase[] {
  const contents = namedContents(phases, params);
  if (contents.length > 0) {
    for (const content of contents) {
      const hit = resolveTask(phases, content, errors);
      if (hit !== undefined) hit.phase.tasks = hit.phase.tasks.filter((task) => task !== hit.task);
    }
    return phases;
  }
  if (params.phase !== undefined && params.phase !== "") {
    const phase = resolvePhase(phases, params.phase, errors);
    if (phase !== undefined) phase.tasks = [];
    return phases;
  }
  errors.push("rm needs a task, items or a phase");
  return phases;
}

function apply(phases: TodoPhase[], params: TodoParams, errors: string[]): TodoPhase[] {
  switch (params.op) {
    case "init":
      return initPhases(params, errors);
    case "start": {
      const contents = taskTargets(phases, params.task);
      if (contents.length > 1) {
        errors.push("start takes a single task: only one task can be in progress");
        return phases;
      }
      const hit = resolveTask(phases, contents[0], errors);
      if (hit === undefined) return phases;
      for (const task of phases.flatMap((phase) => phase.tasks)) {
        if (task.status === "in_progress" && task !== hit.task) task.status = "pending";
      }
      hit.task.status = "in_progress";
      return phases;
    }
    case "done":
      for (const task of targetTasks(phases, params, errors)) task.status = "completed";
      return phases;
    case "drop":
      for (const task of targetTasks(phases, params, errors)) task.status = "abandoned";
      return phases;
    case "rm":
      return removeTasks(phases, params, errors);
    case "append":
      return appendItems(phases, params, errors);
    case "view":
      return phases;
  }
}

/** One task in progress at most; none in progress starts the earliest pending one. */
function normalizeInProgress(phases: TodoPhase[]): void {
  const tasks = phases.flatMap((phase) => phase.tasks);
  const inProgress = tasks.filter((task) => task.status === "in_progress");
  for (const task of inProgress.slice(1)) task.status = "pending";
  if (inProgress.length > 0) return;
  const first = tasks.find((task) => task.status === "pending");
  if (first !== undefined) first.status = "in_progress";
}

function completions(previous: readonly TodoPhase[], next: readonly TodoPhase[]): TodoCompletion[] {
  const before = new Map<string, TodoStatus>();
  for (const phase of previous)
    for (const task of phase.tasks) before.set(`${phase.name}\0${task.content}`, task.status);
  const done: TodoCompletion[] = [];
  for (const phase of next) {
    for (const task of phase.tasks) {
      if (task.status !== "completed") continue;
      const was = before.get(`${phase.name}\0${task.content}`);
      if (was !== undefined && was !== "completed") done.push({ phase: phase.name, content: task.content });
    }
  }
  return done;
}

/**
 * The `op` of a call that left it out, when its shape says it unambiguously: `list` is an init; `items` with a
 * `phase` an append; bare `items` an init when there is no list yet.
 */
function inferOp(args: Record<string, unknown>, hasList: boolean): TodoOp | undefined {
  if (Array.isArray(args.list) && args.list.length > 0) return "init";
  if (Array.isArray(args.items) && args.items.length > 0) {
    if (typeof args.phase === "string" && args.phase !== "") return "append";
    if (!hasList) return "init";
  }
  return undefined;
}

const isOpen = (task: TodoItem) => task.status === "pending" || task.status === "in_progress";
const isClosed = (task: TodoItem) => task.status === "completed" || task.status === "abandoned";

/** The text the agent reads of the list (omp's summary). */
function summary(phases: readonly TodoPhase[], errors: readonly string[], readOnly: boolean): string {
  const tasks = phases.flatMap((phase) => phase.tasks);
  if (tasks.length === 0) {
    if (errors.length > 0) return `Errors: ${errors.join("; ")}`;
    return readOnly ? "Todo list is empty." : "Todo list cleared.";
  }
  const remaining = phases.flatMap((phase) =>
    phase.tasks.filter(isOpen).map((task) => ({ ...task, phase: phase.name })),
  );
  let current = phases.findIndex((phase) => phase.tasks.some((task) => task.status === "in_progress"));
  if (current === -1) current = phases.findIndex((phase) => phase.tasks.some((task) => task.status === "pending"));
  if (current === -1) current = phases.length - 1;
  const active = phases[current] as TodoPhase;
  const lines: string[] = [];
  if (errors.length > 0) lines.push(`Errors: ${errors.join("; ")}`);
  if (remaining.length === 0) lines.push("Remaining items: none.");
  else {
    lines.push(`Remaining items (${remaining.length}):`);
    for (const task of remaining) lines.push(`  - ${task.content} [${task.status}] (${task.phase})`);
  }
  const workedAhead = phases.some((phase, index) => index > current && phase.tasks.some(isClosed));
  lines.push(`Overall: ${tasks.filter(isClosed).length}/${tasks.length} done, ${remaining.length} open.`);
  lines.push(
    `Active phase ${current + 1}/${phases.length} "${active.name}" (${active.tasks.filter(isClosed).length}/${active.tasks.length})${
      workedAhead
        ? " — the in-progress pointer auto-advances to the earliest open task on each completion, so it can sit behind out-of-order work (nothing was un-completed)."
        : "."
    }`,
  );
  for (const phase of phases) {
    lines.push(`  ${phase.name}:`);
    for (const task of phase.tasks) {
      const box = task.status === "completed" ? "[X]" : "[ ]";
      const tag = task.status === "in_progress" ? " (in progress)" : task.status === "abandoned" ? " (dropped)" : "";
      lines.push(`    - ${box} ${task.content}${tag}`);
    }
  }
  return lines.join("\n");
}

/** The reminder about the open tasks of `phases`; `undefined` when none is open. */
export function reminderText(phases: readonly TodoPhase[]): string | undefined {
  const open = phases
    .map((phase) => ({ name: phase.name, tasks: phase.tasks.filter(isOpen) }))
    .filter((phase) => phase.tasks.length > 0);
  const count = open.reduce((sum, phase) => sum + phase.tasks.length, 0);
  if (count === 0) return undefined;
  const list = open.map((phase) => `- ${phase.name}\n${phase.tasks.map((task) => `  - ${task.content}`).join("\n")}`);
  return [
    "<system-reminder>",
    `You stopped with ${count} incomplete todo item(s):`,
    list.join("\n"),
    "",
    "Please continue working on these tasks or mark them complete (or drop them) if finished.",
    "</system-reminder>",
  ].join("\n");
}

/** Whether a reply ends by asking the user something: the reminder would talk over the question. */
function asksUser(text: string): boolean {
  const last =
    text
      .trim()
      .split(/\r?\n\s*\r?\n/)
      .at(-1)
      ?.trim() ?? "";
  return /\?\s*[*_)`"']*$/.test(last);
}

function assistantText(message: unknown): string {
  if (!isObject(message) || message.role !== "assistant" || !Array.isArray(message.content)) return "";
  return message.content
    .flatMap((block: unknown) => (isObject(block) && block.type === "text" ? [String(block.text)] : []))
    .join("\n");
}

/** Whether a background job or a subagent the thread's agent started still runs; a kernel that does not say: no. */
async function backgroundWork(host: ThreadHostContext): Promise<boolean> {
  const [jobs, children] = await Promise.all([
    host.callKernel(AGENT_JOBS, {}).catch(() => null) as Promise<AgentJobIds | null>,
    host.callKernel(SubagentKernelMethods.running, {}).catch(() => null) as Promise<RunningChildren | null>,
  ]);
  return (jobs?.jobIds.length ?? 0) > 0 || (children?.threadIds.length ?? 0) > 0;
}

/** Installs `todo` and its reminder in one session. */
function installTodo(pi: ExtensionAPI, host: ThreadHostContext): void {
  /** The session's list; `undefined` until read from its branch (at start, after a navigation). */
  let phases: TodoPhase[] | undefined;
  /** The reminder of the current run was sent. */
  let reminded = false;

  pi.on("session_start", (_event, ctx) => {
    phases = branchPhases(ctx.sessionManager);
  });
  pi.on("session_tree", (_event, ctx) => {
    phases = branchPhases(ctx.sessionManager);
  });

  pi.registerTool({
    name: "todo",
    label: "Todo",
    description: DESCRIPTION,
    parameters,
    // Calls run one at a time: each reads the list the one before left.
    executionMode: "sequential",
    prepareArguments(args) {
      if (isObject(args) && args.op === undefined) {
        const op = inferOp(args, (phases?.length ?? 0) > 0);
        if (op !== undefined) return { ...args, op } as TodoParams;
      }
      return args as TodoParams;
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      // The list is replaced on each change, never changed in place: `previous` stays as it is.
      phases ??= branchPhases(ctx.sessionManager);
      const previous = phases;
      const storage = ctx.sessionManager.getSessionFile() === undefined ? "memory" : "session";
      const readOnly = params.op === "view";
      const errors: string[] = [];
      const next = readOnly ? previous : apply(clonePhases(previous), params, errors);
      if (!readOnly) normalizeInProgress(next);
      // A call with any error changes nothing: a half-applied one would make its retry fail on what did land.
      const failed = errors.length > 0;
      const effective = failed ? previous : next;
      const details: TodoDetails = { op: params.op, phases: effective, storage };
      if (!readOnly && !failed) {
        phases = next;
        const done = completions(previous, next);
        if (done.length > 0) details.completedTasks = done;
      }
      return {
        content: [{ type: "text" as const, text: summary(effective, errors, readOnly) }],
        details,
        ...(failed ? { isError: true } : {}),
      };
    },
  });

  pi.on("agent_before_settle", async (event) => {
    if (reminded || event.outcome !== "completed") return;
    const text = reminderText(phases ?? []);
    if (text === undefined) return;
    const last = event.context.contextMessages.findLast((message) => message.role === "assistant");
    if (asksUser(assistantText(last))) return;
    // Background jobs and subagents wake the agent when they end: it may well stop until then. A kernel that cannot
    // answer (a test's fake) knows none.
    if (await backgroundWork(host)) return;
    reminded = true;
    // A follow-up rather than a boundary entry: it streams as a message (the windows show it at once), and the queued
    // message makes the run continue.
    pi.sendMessage(
      { customType: TODO_REMINDER, content: [{ type: "text", text }], display: false },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  });
  pi.on("agent_settled", () => {
    reminded = false;
  });
}

export const todoFeature: ThreadFeature = {
  name: "todo",
  extension: installTodo,
};
