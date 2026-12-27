/**
 * The left column (UI-020..023, UI-026): state badges, one section per workspace with its threads and
 * its archived ones, the full-text filter (local fields plus `threads.search`), collapsed sections, unread marks and
 * the "next thread needing attention" and next/previous thread shortcuts.
 */

import type { ThreadState as MarkState } from "@omfp/kit";
import type { CreateWorkspaceParams, ThreadSummary, Workspace } from "@omfp/protocol";
import { strings } from "../strings/index.ts";
import type { AgentJobRow } from "./agent-jobs.ts";
import { hasTags, parseTagQuery } from "./tags.ts";

/** What a thread's badge says; also its `data-status` token. */
export type ThreadStatus = "awaiting" | "failed" | "running" | "starting" | "idle" | "stopped";

/** Attention first, then the process, then omp's settled flag. */
export function threadStatus(thread: ThreadSummary): ThreadStatus {
  if (thread.needsAttention) {
    return "awaiting";
  }
  switch (thread.process.state) {
    case "failed":
      return "failed";
    case "starting":
      return "starting";
    case "running":
      return thread.settled ? "idle" : "running";
    case "stopped":
      return "stopped";
  }
}

/** The kit state mark of a thread (UI-137, UI-157): running, awaiting and failed win; else unread or idle. */
export function threadMark(status: ThreadStatus, unread = false): MarkState {
  switch (status) {
    case "running":
    case "starting":
      return "running";
    case "awaiting":
      return "awaiting";
    case "failed":
      return "failed";
    default:
      return unread ? "unread" : "idle";
  }
}

export function statusLabel(status: ThreadStatus): string {
  return strings.shell.status[status];
}

/** The title to show: the thread's, or "New thread" while it has none (DMN-1070). */
export function displayTitle(thread: Pick<ThreadSummary, "title">): string {
  return thread.title.trim() === "" ? strings.shell.untitled : thread.title;
}

/** The filter of the column (UI-022, UI-240, UI-2117): the query, what `threads.search` found for it, a spawned tree, and lagging-only. */
export interface ThreadFilter {
  readonly query: string;
  /** Snippet by thread id of the conversation matches of `query` (DMN-076); empty while unknown. */
  readonly conversation: ReadonlyMap<string, string>;
  /** Only these threads: the spawned tree of the "spawned by" filter (UI-240). */
  readonly spawned?: ReadonlySet<string>;
  /** Only threads whose queue is currently falling behind (`queue.lagging`, UI-2117). */
  readonly laggingOnly?: boolean;
}

/** A query is typed, a spawned tree is chosen, or lagging-only is active: sections without matching threads are hidden
 * and collapsed ones are shown. */
export function isFiltering(filter: ThreadFilter): boolean {
  return filter.query.trim() !== "" || filter.spawned !== undefined || filter.laggingOnly === true;
}

/** `query` (case-insensitive) is in the title, the workspace's name or one of its top-level folders' names. */
function matchesLocally(thread: ThreadSummary, workspace: Workspace | undefined, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return true;
  }
  const fields = [
    displayTitle(thread),
    ...(workspace === undefined ? [] : [workspace.name, ...workspace.folders.map((folder) => folder.name)]),
  ];
  return fields.some((field) => field.toLowerCase().includes(needle));
}

/** The thread passes `filter`: in its spawned tree, if any, and matching the query locally or through its
 * conversation. */
function matchesFilter(thread: ThreadSummary, workspace: Workspace | undefined, filter: ThreadFilter): boolean {
  if (filter.spawned !== undefined && !filter.spawned.has(thread.id)) {
    return false;
  }
  if (filter.laggingOnly === true && thread.queue?.lagging !== true) {
    return false;
  }
  const tagged = parseTagQuery(filter.query);
  if (tagged !== undefined && !hasTags(thread, tagged.tags)) {
    return false;
  }
  const words = tagged?.words ?? filter.query;
  return matchesLocally(thread, workspace, words) || (words.trim() !== "" && filter.conversation.has(thread.id));
}

/** The thread whose agent created `thread` (AGT-070), if an agent did. */
export function spawnerOf(thread: ThreadSummary): string | undefined {
  const { createdBy } = thread.provenance;
  return createdBy.kind === "thread" ? createdBy.threadId : undefined;
}

/** The spawned tree of `rootId` (AGT-070): the thread and every thread it spawned, directly or through threads it
 * spawned, archived ones included. */
export function spawnedTree(threads: readonly ThreadSummary[], rootId: string): ReadonlySet<string> {
  return treeOf(spawnedChildren(threads), rootId);
}

/** How many threads each thread spawned, transitively (its spawned tree without itself); threads that spawned none
 * are left out. */
export function spawnedCounts(threads: readonly ThreadSummary[]): ReadonlyMap<string, number> {
  const children = spawnedChildren(threads);
  return new Map([...children.keys()].map((id) => [id, treeOf(children, id).size - 1]));
}

function spawnedChildren(threads: readonly ThreadSummary[]): ReadonlyMap<string, readonly string[]> {
  const children = new Map<string, string[]>();
  for (const thread of threads) {
    const spawner = spawnerOf(thread);
    if (spawner !== undefined) {
      children.set(spawner, [...(children.get(spawner) ?? []), thread.id]);
    }
  }
  return children;
}

function treeOf(children: ReadonlyMap<string, readonly string[]>, rootId: string): ReadonlySet<string> {
  const tree = new Set([rootId]);
  const pending = [rootId];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    for (const child of children.get(id) ?? []) {
      if (!tree.has(child)) {
        tree.add(child);
        pending.push(child);
      }
    }
  }
  return tree;
}

/** "+ workspace" input starting with `/` or `~` is the path of a folder to link, anything else a name (UI-023). */
export function isWorkspacePath(input: string): boolean {
  const trimmed = input.trim();
  return trimmed.startsWith("/") || trimmed.startsWith("~");
}

/** `workspaces.create` params for the "+ workspace" input: `{ link }` for a path (without trailing slashes), else
 * `{ name }`, or `{}` when empty (the daemon picks the placeholder name). */
export function newWorkspaceParams(input: string): CreateWorkspaceParams {
  const trimmed = input.trim();
  if (isWorkspacePath(trimmed)) {
    return { link: trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed };
  }
  return trimmed === "" ? {} : { name: trimmed };
}

/** One workspace of the column. */
export interface Section {
  readonly workspace: Workspace;
  /**
   * Its non-archived threads that pass the filter, by `position` (UI-620), each followed by its listed children,
   * nested (UI-1063), but those of a collapsed thread (UI-1064); without a filter, not those listed under its jobs
   * (UI-992).
   */
  readonly threadIds: readonly string[];
  /** Its archived threads that pass the filter, most recently archived first (`archivedAt` descending, ties by
   * `position`, then id; UI-026), each followed by its listed children, nested as the others. */
  readonly archivedIds: readonly string[];
  /** Its threads listed under their job's row rather than among its threads, filter or not (UI-992). */
  readonly jobThreadIds: readonly string[];
  /** How deep each thread of `threadIds` and `archivedIds` nests: 0 when its parent is not listed with it (UI-1063). */
  readonly depths: ReadonlyMap<string, number>;
  /** How many children each listed thread has listed under it, shown or collapsed; absent for none (UI-1064). */
  readonly childCounts: ReadonlyMap<string, number>;
  /**
   * The background commands listed right after each row (UI-1070): a thread's come after its children, one level
   * deeper than it, unless it is collapsed (UI-1073).
   */
  readonly jobsAfter: ReadonlyMap<string, readonly PlacedJob[]>;
  /** How many background commands each listed thread has, shown or collapsed; absent for none (UI-1073). */
  readonly jobCounts: ReadonlyMap<string, number>;
}

/** A background command's row in the column, at its depth (UI-1070). */
export interface PlacedJob {
  readonly job: AgentJobRow;
  readonly depth: number;
}

/** What {@link nested} tells about the rows it lists. */
interface Nesting {
  readonly depths: Map<string, number>;
  readonly childCounts: Map<string, number>;
  readonly jobsAfter: Map<string, PlacedJob[]>;
  readonly jobCounts: Map<string, number>;
}

/**
 * `threads` (in their order) as a tree (UI-1063): each followed by its children among them, in their order, nested
 * one level deeper, then by its background commands of `jobs` (UI-1070), unless it is in `collapsed` (UI-1064,
 * UI-1073); a thread whose parent is not among them comes at the top level. What it tells about the rows goes to
 * `nesting`.
 */
function nested(
  threads: readonly ThreadSummary[],
  collapsed: ReadonlySet<string>,
  jobs: ReadonlyMap<string, readonly AgentJobRow[]>,
  nesting: Nesting,
): string[] {
  const listed = new Set(threads.map((thread) => thread.id));
  const children = new Map<string, ThreadSummary[]>();
  const roots: ThreadSummary[] = [];
  for (const thread of threads) {
    const parent = thread.parentThreadId;
    if (parent !== undefined && listed.has(parent)) {
      children.set(parent, [...(children.get(parent) ?? []), thread]);
    } else {
      roots.push(thread);
    }
  }
  const order: string[] = [];
  const visit = (thread: ThreadSummary, depth: number) => {
    order.push(thread.id);
    nesting.depths.set(thread.id, depth);
    const own = children.get(thread.id) ?? [];
    const commands = jobs.get(thread.id) ?? [];
    if (own.length > 0) {
      nesting.childCounts.set(thread.id, own.length);
    }
    if (commands.length > 0) {
      nesting.jobCounts.set(thread.id, commands.length);
    }
    if (collapsed.has(thread.id)) {
      return;
    }
    for (const child of own) {
      visit(child, depth + 1);
    }
    if (commands.length > 0) {
      // After the last row of its subtree, which may already have commands of its own after it.
      const last = order[order.length - 1] ?? thread.id;
      const placed = commands.map((job) => ({ job, depth: depth + 1 }));
      nesting.jobsAfter.set(last, [...(nesting.jobsAfter.get(last) ?? []), ...placed]);
    }
  };
  for (const root of roots) {
    visit(root, 0);
  }
  return order;
}

/** The names of the declared jobs by workspace id, for the workspaces whose `jobs/<id>` (PRT-200) the window holds. */
export type DeclaredJobs = ReadonlyMap<string, ReadonlySet<string>>;

const NO_DECLARED_JOBS: DeclaredJobs = new Map();
const NO_JOBS: ReadonlyMap<string, readonly AgentJobRow[]> = new Map();

/**
 * `thread` is listed under its job's row in the left column rather than among its workspace's threads (UI-992): a
 * non-archived thread a job made (PRT-209) in a workspace with jobs, while that workspace declares the job, or its jobs
 * are not read yet. A thread of a job no longer declared stays in the list, where nothing else would reach it.
 */
export function isListedUnderJob(thread: ThreadSummary, workspace: Workspace, declared: DeclaredJobs): boolean {
  const { createdBy } = thread.provenance;
  if (createdBy.kind !== "job" || isArchived(thread) || workspace.jobs === undefined || workspace.jobs === null) {
    return false;
  }
  return declared.get(workspace.id)?.has(createdBy.job) ?? true;
}

/** What takes the focus when the thread or workspace under it leaves the column (UI-285). */
export type RemovalFocus =
  | { readonly kind: "thread"; readonly threadId: string; readonly workspaceId: string }
  | { readonly kind: "addThread"; readonly workspaceId: string }
  | { readonly kind: "workspace"; readonly workspaceId: string }
  | { readonly kind: "newWorkspace" };

/** The first of `before` missing from `after`'s neighbour: the next one still there, else the previous one; `null`
 * when none is left, `undefined` when nothing went. */
function neighbour(before: readonly string[], after: readonly string[]): string | null | undefined {
  const kept = new Set(after);
  const gone = before.findIndex((id) => !kept.has(id));
  if (gone === -1) {
    return undefined;
  }
  return (
    before.slice(gone + 1).find((id) => kept.has(id)) ?? before.slice(0, gone).findLast((id) => kept.has(id)) ?? null
  );
}

/**
 * Where the focus goes when the column changes from `before` to `after` under it (UI-285): a workspace that went
 * hands it to the next workspace's head, else the previous one's, else "+ workspace"; a thread that left a list
 * (archived, deleted) to the next row of that list, else the previous one, else its workspace's "+ thread".
 */
export function focusAfterRemoval(before: readonly Section[], after: readonly Section[]): RemovalFocus | undefined {
  const workspace = neighbour(
    before.map((section) => section.workspace.id),
    after.map((section) => section.workspace.id),
  );
  if (workspace !== undefined) {
    return workspace === null ? { kind: "newWorkspace" } : { kind: "workspace", workspaceId: workspace };
  }
  for (const section of after) {
    const workspaceId = section.workspace.id;
    const previous = before.find((candidate) => candidate.workspace.id === workspaceId);
    if (previous === undefined) {
      continue;
    }
    const active = neighbour(previous.threadIds, section.threadIds);
    const thread = active === undefined ? neighbour(previous.archivedIds, section.archivedIds) : active;
    if (thread !== undefined) {
      return thread === null ? { kind: "addThread", workspaceId } : { kind: "thread", threadId: thread, workspaceId };
    }
  }
  return undefined;
}

/**
 * The thread the window shows once the selected `threadId` is archived or deleted (UI-1023): the next active thread of
 * its workspace in the left column's order (`position`), else the previous one, never a job's thread (listed under its
 * job, UI-992); `undefined` when none is left there.
 */
export function selectionAfterClosing(threads: Iterable<ThreadSummary>, threadId: string): string | undefined {
  const all = [...threads];
  const workspaceId = all.find((thread) => thread.id === threadId)?.workspaceId;
  const listed = all
    .filter(
      (thread) =>
        thread.workspaceId === workspaceId &&
        (thread.id === threadId || (!isArchived(thread) && thread.provenance.createdBy.kind !== "job")),
    )
    .sort((a, b) => a.position - b.position)
    .map((thread) => thread.id);
  return (
    neighbour(
      listed,
      listed.filter((id) => id !== threadId),
    ) ?? undefined
  );
}

/**
 * Every workspace with its threads (UI-020), in the daemon's order (`position`, UI-620; equal ones by name); while
 * filtering, only threads that match and only workspaces with one (UI-022). Threads of an unknown workspace are not
 * listed; the threads of a declared job (`declared`) are listed under its row instead, unless they match a filter
 * (UI-992). Children nest under their parent (UI-1063), then the background commands of `jobs` (by thread id,
 * UI-1070); those of a thread in `collapsedParents` are left out, unless a filter is typed (UI-1064, UI-1073). A
 * disposable thread (`ephemeral`) is left out unless it needs the user (UI-1205).
 */
export function sidebarSections(
  threads: readonly ThreadSummary[],
  workspaces: readonly Workspace[],
  filter: ThreadFilter,
  declared: DeclaredJobs = NO_DECLARED_JOBS,
  collapsedParents: readonly string[] = [],
  jobs: ReadonlyMap<string, readonly AgentJobRow[]> = NO_JOBS,
): Section[] {
  const filtering = isFiltering(filter);
  const collapsed = new Set(filtering ? [] : collapsedParents);
  const ordered = [...threads].sort((a, b) => a.position - b.position);
  return [...workspaces]
    .sort(
      (a, b) => a.position - b.position || compare(a.name.toLowerCase(), b.name.toLowerCase()) || compare(a.id, b.id),
    )
    .map((workspace) => {
      // A disposable thread is listed only while it needs the user (UI-1205).
      const own = ordered.filter(
        (thread) => thread.workspaceId === workspace.id && (thread.ephemeral !== true || thread.needsAttention),
      );
      const underJobs = own.filter((thread) => isListedUnderJob(thread, workspace, declared));
      const shown = own.filter((thread) => matchesFilter(thread, workspace, filter));
      const nesting: Nesting = {
        depths: new Map(),
        childCounts: new Map(),
        jobsAfter: new Map(),
        jobCounts: new Map(),
      };
      const active = shown.filter((thread) => !isArchived(thread) && (filtering || !underJobs.includes(thread)));
      const archived = shown
        .filter(isArchived)
        .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0) || a.position - b.position || compare(a.id, b.id));
      return {
        workspace,
        threadIds: nested(active, collapsed, jobs, nesting),
        archivedIds: nested(archived, collapsed, jobs, nesting),
        jobThreadIds: underJobs.map((thread) => thread.id),
        ...nesting,
      };
    })
    .filter((section) => !filtering || section.threadIds.length + section.archivedIds.length > 0);
}

/** The section's threads are hidden: collapsed by the user, unless a filter is typed. */
export function isCollapsed(workspaceId: string, collapsed: readonly string[], filter: ThreadFilter): boolean {
  return !isFiltering(filter) && collapsed.includes(workspaceId);
}

/** `ids` with `id` added, or removed when it was there. */
export function toggled(ids: readonly string[], id: string): readonly string[] {
  return ids.includes(id) ? ids.filter((candidate) => candidate !== id) : [...ids, id];
}

/** A stored list of ids (the collapsed sections, kept across reloads); `undefined` when it is not one. */
export function decodeIds(stored: unknown): readonly string[] | undefined {
  return Array.isArray(stored) && stored.every((entry) => typeof entry === "string") ? stored : undefined;
}

/** Queries shorter than this are not sent to `threads.search` (DMN-076). */
const MIN_SEARCH_LENGTH = 2;
/** Pause after the last keystroke before `threads.search` is called. */
export const SEARCH_DELAY_MS = 200;

/** One `threads.search` hit. */
export interface SearchHit {
  readonly threadId: string;
  readonly snippet: string;
}

/** Runs `run` after `ms` milliseconds; returns the cancel function. */
export type Schedule = (run: () => void, ms: number) => () => void;

/**
 * The conversation part of the filter (UI-022): `threads.search` once typing pauses, reporting only the answer to the
 * latest query (an older answer arriving late is dropped); short queries report no match at once.
 */
export class ConversationSearch {
  readonly #search: (query: string) => Promise<readonly SearchHit[]>;
  readonly #schedule: Schedule;
  readonly #onResults: (query: string, snippets: ReadonlyMap<string, string>) => void;
  #latest = 0;
  #cancel: (() => void) | undefined;

  constructor(
    search: (query: string) => Promise<readonly SearchHit[]>,
    schedule: Schedule,
    onResults: (query: string, snippets: ReadonlyMap<string, string>) => void,
  ) {
    this.#search = search;
    this.#schedule = schedule;
    this.#onResults = onResults;
  }

  /** The query changed. */
  update(query: string): void {
    this.#cancel?.();
    this.#cancel = undefined;
    this.#latest += 1;
    const request = this.#latest;
    const trimmed = query.trim();
    if (trimmed.length < MIN_SEARCH_LENGTH) {
      this.#onResults(query, new Map());
      return;
    }
    const report = (hits: readonly SearchHit[]) => {
      if (request === this.#latest) {
        this.#onResults(query, new Map(hits.map((hit) => [hit.threadId, hit.snippet])));
      }
    };
    this.#cancel = this.#schedule(() => {
      this.#search(trimmed).then(report, () => report([]));
    }, SEARCH_DELAY_MS);
  }

  /** Drops the pending call and any answer still to come. */
  dispose(): void {
    this.#cancel?.();
    this.#cancel = undefined;
    this.#latest += 1;
  }
}

/** A move through the threads: by `delta` threads, or to one end. */
export type Move = number | "top" | "bottom";

/**
 * The thread a move selects in Threads mode, the column shown or not (UI-989, UI-095): one step (`1`, `-1`) is
 * {@link adjacentThread}'s, wrapping around; a longer one goes that many threads and stops at the ends; `top` and
 * `bottom` are the first and last thread. Each counts only the threads {@link adjacentThread} stops on. From a thread
 * the column does not list, the first step is {@link adjacentThread}'s.
 */
export function steppedThread(
  sections: readonly Section[],
  collapsed: readonly string[],
  filter: ThreadFilter,
  current: string | undefined,
  workspaceId: string | undefined,
  move: Move,
): string | undefined {
  if (move === 1 || move === -1) {
    return adjacentThread(sections, collapsed, filter, current, workspaceId, move);
  }
  const selectable = sections.flatMap((section) =>
    isCollapsed(section.workspace.id, collapsed, filter) ? [] : section.threadIds,
  );
  if (move === "top" || move === "bottom") {
    return move === "top" ? selectable[0] : selectable[selectable.length - 1];
  }
  const direction = move > 0 ? 1 : -1;
  let from = current === undefined ? -1 : selectable.indexOf(current);
  if (from < 0) {
    const first = adjacentThread(sections, collapsed, filter, current, workspaceId, direction);
    if (first === undefined) {
      return undefined;
    }
    from = selectable.indexOf(first) - direction;
  }
  return selectable[Math.min(selectable.length - 1, Math.max(0, from + move))];
}

/** A place of the left column for {@link adjacentThread}: a thread row, or the end of a workspace's section. */
interface ColumnPlace {
  readonly id?: string;
  readonly end?: string;
  readonly selectable: boolean;
}

/**
 * The thread `thread.next` (`step` 1) or `thread.prev` (-1) selects from anywhere (UI-989, UI-990): the next or
 * previous one in the left column's order across workspaces, wrapping around at both ends; archived threads, the
 * threads of collapsed sections and, while filtering, those that do not match (the sections leave them out) are
 * skipped. The start is `current` where the column lists it, else the end of `workspaceId`'s section (a draft thread,
 * a thread the filter hides), else the top (next) or the bottom (previous). `current` itself only when it is the
 * only one.
 */
export function adjacentThread(
  sections: readonly Section[],
  collapsed: readonly string[],
  filter: ThreadFilter,
  current: string | undefined,
  workspaceId: string | undefined,
  step: 1 | -1,
): string | undefined {
  // Every place of the column in order, each section's end included (where its draft row and "+ thread" sit).
  const places = sections.flatMap((section): ColumnPlace[] => {
    const open = !isCollapsed(section.workspace.id, collapsed, filter);
    return [
      ...section.threadIds.map((id) => ({ id, selectable: open })),
      ...section.archivedIds.map((id) => ({ id, selectable: false })),
      { end: section.workspace.id, selectable: false },
    ];
  });
  const listed = current === undefined ? -1 : places.findIndex((place) => place.id === current);
  const end = places.findIndex((place) => place.end !== undefined && place.end === workspaceId);
  const start = listed >= 0 ? listed : end >= 0 ? end : step > 0 ? -1 : places.length;
  for (let offset = 1; offset <= places.length; offset += 1) {
    const place = places[(((start + step * offset) % places.length) + places.length) % places.length];
    if (place?.selectable === true && place.id !== undefined) {
      return place.id;
    }
  }
  return undefined;
}

/**
 * The next thread awaiting input after `current` in index order, wrapping around; `current` itself only when it is the
 * only one (UI-021).
 */
export function nextNeedingAttention(
  threads: readonly ThreadSummary[],
  current: string | undefined,
): string | undefined {
  const candidates = threads.filter((thread) => !isArchived(thread));
  const position = current === undefined ? -1 : candidates.findIndex((thread) => thread.id === current);
  const start = position + 1;
  for (let offset = 0; offset < candidates.length; offset += 1) {
    const thread = candidates[(start + offset) % candidates.length];
    if (thread?.needsAttention === true) {
      return thread.id;
    }
  }
  return undefined;
}

/** Non-archived threads awaiting input. */
export function waitingCount(threads: readonly ThreadSummary[]): number {
  return threads.filter((thread) => !isArchived(thread) && thread.needsAttention).length;
}

/** `updatedAt` of each thread when this window last showed it (UI-020). */
export type Seen = ReadonlyMap<string, number>;

/**
 * A thread has news the user has not seen: it changed after the last time it was shown (UI-020). The selected thread
 * is never unread; a thread the window has never observed has no baseline yet and is not unread.
 */
export function isUnread(thread: ThreadSummary, seen: Seen, selected: string | undefined): boolean {
  const baseline = seen.get(thread.id);
  return selected !== thread.id && baseline !== undefined && thread.updatedAt > baseline;
}

/**
 * `seen` after the index changed: threads observed for the first time get their current `updatedAt` as baseline, and
 * the selected thread is always seen. The same object when nothing changes, so callers can skip the write.
 */
export function updateSeen(seen: Seen, threads: readonly ThreadSummary[], selected: string | undefined): Seen {
  const updates = threads.filter((thread) => {
    const baseline = seen.get(thread.id);
    return baseline === undefined || (thread.id === selected && baseline < thread.updatedAt);
  });
  if (updates.length === 0) {
    return seen;
  }
  const next = new Map(seen);
  for (const thread of updates) {
    next.set(thread.id, thread.updatedAt);
  }
  return next;
}

export function isArchived(thread: ThreadSummary): boolean {
  return thread.archivedAt !== undefined && thread.archivedAt !== null;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Where a fork or a handoff comes from, as its header and row show it (UI-664, UI-665, UI-1739). */
export interface ForkLineage {
  readonly handoff?: true;
  readonly sourceId: string;
  /** The source's title now, else the one it had when it was forked (a deleted source). */
  readonly sourceTitle: string;
  /** The source still exists: its title selects it. */
  readonly sourceExists: boolean;
  /** The first line of the message the fork ends at; `undefined` for a copy of the whole session. */
  readonly message: string | undefined;
  /** `Forked from <title> at “<message>”`. */
  readonly label: string;
}

/** The tool list of a thread created with one (UI-1240): its short label and its tooltip. */
export interface ThreadTools {
  readonly tools: readonly string[];
  /** `3 tools`, `1 tool`, `no tools`. */
  readonly label: string;
  /** The allowed tools, or that there is none. */
  readonly tip: string;
}

/** The tool list of `thread` (`ThreadSummary.tools`), `undefined` for a thread with every tool (absent or `null`). */
export function threadTools(thread: {
  readonly tools?: readonly string[] | null | undefined;
}): ThreadTools | undefined {
  const tools = thread.tools;
  if (tools === undefined || tools === null) {
    return undefined;
  }
  const text = strings.shell.threadTools;
  return { tools, label: text.label(tools.length), tip: text.tip(tools) };
}

/** A local handoff link discloses no stored title when its source is gone. */
export function forkLineage(
  thread: Pick<ThreadSummary, "forkedFrom"> & Partial<Pick<ThreadSummary, "provenance">>,
  threads: ReadonlyMap<string, Pick<ThreadSummary, "title">>,
): ForkLineage | undefined {
  const who = thread.provenance?.createdBy;
  if (who?.kind === "user" && who.handoffFrom) {
    const source = threads.get(who.handoffFrom);
    const sourceTitle = source ? displayTitle(source) : strings.shell.handoff.missing;
    return Object.freeze({
      handoff: true,
      sourceId: who.handoffFrom,
      sourceTitle,
      sourceExists: !!source,
      message: undefined,
      label: strings.shell.handoff.lineage(sourceTitle),
    });
  }
  const origin = thread.forkedFrom;
  if (origin === undefined || origin === null) {
    return undefined;
  }
  const source = threads.get(origin.threadId);
  const sourceTitle = source === undefined ? displayTitle(origin) : displayTitle(source);
  const message = origin.message ?? undefined;
  return {
    sourceId: origin.threadId,
    sourceTitle,
    sourceExists: source !== undefined,
    message,
    label: strings.shell.fork.lineage(sourceTitle, message),
  };
}
