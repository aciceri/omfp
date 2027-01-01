/** UI-1775, UI-1777, UI-2158, UI-2195. Index the active window once. Ranking never executes a command or fetches a preview. */
import type { ThreadSummary } from "@omfp/protocol";
import { type Binding, keyLabel, MAC } from "../keymap/keymap.ts";
import { commandGroup } from "../keymap/which-key.ts";
import { type Command, presetOf } from "../sdk/commands.ts";
import { strings } from "../strings/index.ts";
import { queueDepth } from "../vm/queue.ts";
import { hasTags, parseTagQuery, tagLabel } from "../vm/tags.ts";
import { displayTitle, isArchived } from "../vm/threads.ts";
import { builtinDescription } from "./help.ts";

export type Shelf = "all" | "commands" | "threads" | "workspaces" | "views" | "archive";
type Intent =
  | {
      readonly kind: "command";
      readonly name: string;
      readonly section: "pinned" | "recent" | "suggested" | "commands";
      readonly custom: boolean;
      readonly takesArgs: boolean;
    }
  | { readonly kind: "view" }
  | {
      readonly kind: "workspace";
      readonly latestThreadId: string | undefined;
      readonly latestTitle: string | undefined;
      readonly threadCount: number;
      readonly updatedAt: number;
    }
  | {
      readonly kind: "thread";
      readonly archived: boolean;
      readonly tags: readonly string[];
      readonly workspace: string;
      readonly updatedAt: number;
      readonly matchedConversation?: boolean;
    };
export type Choice = Intent & {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly keys: readonly string[];
  readonly rank: number;
  readonly names: readonly string[];
  readonly search: readonly string[];
};
interface Index {
  readonly commands: readonly Command[];
  readonly scopes: readonly string[];
  readonly bindings: readonly Binding[];
  readonly threads: readonly ThreadSummary[];
  readonly workspaces: ReadonlyMap<
    string,
    {
      readonly name: string;
      readonly position?: number;
      readonly folders?: readonly { readonly name: string }[];
    }
  >;
  readonly views: readonly { readonly id: string; readonly title: string }[];
  readonly recent: readonly string[];
  readonly phone: boolean;
}
const topics = new Map([
  ["thread.access", "yolo full yolo supervised permissions profile account access change switch login handoff"],
  ["swarm.open", "full yolo launch orchestrate parallel agents workers swarm remote machines recent runs"],
  ["thread.approvals", "permissions pi yolo supervised approve"],
  ["palette.customize", "edit rebind commands command palette pinned shortcuts keys agent tools customize"],
  [
    "overlay.history",
    "workspace changes history undo step back revert git overlay panels dashboard versions shortcuts json",
  ],
  ["modus", "modus operandi operating mode profile role way of working switch"],
  ["window.theme", "appearance colors color scheme light dark"],
  ["window.zen", "zen focus mode distraction free minimal reading fullscreen hide chrome"],
  ["window.io", "io input output tool calls cards squares details verbose thinking reasoning expand collapse"],
  ["view.thinking", "thinking reasoning io input output tool calls tab details"],
  ["side.toggle", "side panel canvas hide show toggle collapse split"],
  ["threads.collapse", "threads sidebar left column hide show toggle collapse"],
  ["threads.backlog", "queue backlog lagging slow falling behind enqueued messages rate pace"],
  ["thread.tag", "tag label favourite favorite star bookmark mark chat"],
  ["thread.openWindow", "open chat new window tab side by side split second"],
  ["thread.untag", "untag remove tag label unfavourite unfavorite unstar"],
  ["help.messages", "messages notices log history alerts past"],
  ["view.pick", "switch view layout tabs default"],
]);
const suggestions = [
  "window.zen",
  "swarm.open",
  "thread.access",
  "thread.new",
  "window.io",
  "view.thinking",
  "window.theme",
  "palette.customize",
];
function placement(id: string, pinned: boolean, pinnedTargets: ReadonlySet<string>, recent: readonly string[]) {
  if (pinned) return Object.freeze({ section: "pinned", rank: 0 });
  if (!pinnedTargets.has(id)) {
    const previous = recent.indexOf(id);
    if (previous !== -1) return Object.freeze({ section: "recent", rank: 10 + previous });
    if (id.startsWith("modus.")) return Object.freeze({ section: "suggested", rank: 25 });
    const suggested = suggestions.indexOf(id);
    if (suggested !== -1) return Object.freeze({ section: "suggested", rank: 30 + suggested });
  }
  return Object.freeze({ section: "commands", rank: 80 });
}
function commandTitle(c: Command) {
  if (c.id === "window.theme") return strings.shell.palette.theme;
  if (c.id === "thread.access") return strings.shell.palette.access;
  return c.title.replace(/\s*\([^()]*(?::\w|<)[^()]*\)/g, "");
}
function normal(s: string) {
  return s
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{Mark}+/gu, "")
    .replace(/⌘|\bcmd\b/g, "meta")
    .replace(/\bcontrol\b/g, "ctrl")
    .replace(/\+/g, "-")
    .trim();
}
function words(lines: readonly string[]) {
  return Object.freeze([...new Set(lines.map(normal).filter(Boolean))]);
}
const none: readonly string[] = Object.freeze([]);

/** Whether choosing `command` opens the `:` line on its name, for the arguments it needs (UI-2083). */
export function asksForArgs(command: Command): boolean {
  return command.optionalArgs !== true && !!command.args?.([]).length;
}

/** Whether `a` beats `b` as a workspace's latest active chat: writable chats first, then newest updated/created (UI-2195). */
function isNewerWorkspaceThread(a: ThreadSummary, b: ThreadSummary): boolean {
  const aReadOnly = a.readOnly === true;
  const bReadOnly = b.readOnly === true;
  if (aReadOnly !== bReadOnly) return !aReadOnly;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt;
  if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt;
  return a.id < b.id;
}

/** The active visible thread to open when choosing a workspace in the palette, or `undefined` to open a draft (UI-2195). */
export function latestWorkspaceThread(
  threads: Iterable<ThreadSummary>,
  workspaceId: string,
): ThreadSummary | undefined {
  let best: ThreadSummary | undefined;
  for (const t of threads) {
    if (t.workspaceId !== workspaceId || isArchived(t) || (t.ephemeral === true && !t.needsAttention)) continue;
    if (best === undefined || isNewerWorkspaceThread(t, best)) best = t;
  }
  return best;
}

function isWorkspaceKeyword(word: string, literal: boolean): boolean {
  if (word === "workspace" || word === "workspaces") return true;
  if (literal) return false;
  return word === "ws" || (word.length >= 6 && "workspaces".startsWith(word));
}

export function buildChoices(index: Index): readonly Choice[] {
  const result: Choice[] = [];
  const { commands, scopes, bindings, recent, phone } = index;
  const keys = new Map<string, string[]>();
  for (const binding of bindings) {
    const value = keys.get(binding.command) ?? [];
    if (!value.includes(binding.keys)) value.push(binding.keys);
    keys.set(binding.command, value);
  }
  const priority = (command: Command) => (command.scope === undefined ? scopes.length : scopes.indexOf(command.scope));
  const visible = new Map<string, Command>();
  for (const c of commands) {
    const order = priority(c);
    if (order < 0 || c.id === "palette.open" || c.enabled?.() === false) continue;
    if (phone && (c.id === "threads.toggle" || c.id === "composer.focus" || commandGroup(c.id) === "navigation"))
      continue;
    const other = visible.get(c.id);
    if (!other || priority(other) > order) visible.set(c.id, c);
  }
  // An exact pin already offers this action. Keep the underlying command searchable and in its ordinary group.
  const pinnedTargets = new Set<string>();
  for (const c of visible.values()) {
    const action = presetOf(c);
    if (action?.pinned && !action.args?.length) pinnedTargets.add(action.command);
  }
  for (const c of visible.values()) {
    const { id, aliases = [] } = c;
    const name = aliases[0] ?? id;
    const action = presetOf(c);
    const pinned = action?.pinned === true;
    const title = action?.title ?? commandTitle(c);
    const detail = action
      ? [action.command, ...(action.args ?? []).map((a) => JSON.stringify(a))].join(" ")
      : `:${name}`;
    const chords = Object.freeze(
      [...(keys.get(id) ?? [])].sort(
        (a, b) => Number(b.includes(MAC ? "Meta-" : "Ctrl-")) - Number(a.includes(MAC ? "Meta-" : "Ctrl-")),
      ),
    );
    const names = words([
      id,
      ...aliases,
      title,
      ...(id === "thread.access" ? ["full yolo"] : []),
      ...chords,
      ...chords.map((k) => keyLabel(k)),
    ]);
    const search = words([
      ...names,
      id.replace(/[.]/g, " "),
      c.title,
      c.description ?? builtinDescription(id) ?? "",
      topics.get(id.startsWith("modus.") ? "modus" : id) ?? "",
      ...(action?.keywords ?? []),
      action?.command ?? "",
    ]);
    result.push(
      Object.freeze({
        kind: "command",
        takesArgs: asksForArgs(c),
        id,
        title,
        detail,
        keys: chords,
        ...placement(id, pinned, pinnedTargets, recent),
        names,
        search,
        name,
        custom: !!action,
      }),
    );
  }
  for (const { id, title } of index.views) {
    const names = words([title, id]);
    result.push(Object.freeze({ kind: "view", id, title, detail: id, rank: 60, keys: none, names, search: names }));
  }
  const latestByWorkspace = new Map<string, ThreadSummary>();
  const activeCountByWorkspace = new Map<string, number>();
  for (const t of index.threads) {
    if (isArchived(t) || (t.ephemeral === true && !t.needsAttention)) continue;
    activeCountByWorkspace.set(t.workspaceId, (activeCountByWorkspace.get(t.workspaceId) ?? 0) + 1);
    const prev = latestByWorkspace.get(t.workspaceId);
    if (prev === undefined || isNewerWorkspaceThread(t, prev)) latestByWorkspace.set(t.workspaceId, t);
  }
  const orderedWorkspaces = [...index.workspaces.entries()].sort(([aId, a], [bId, b]) => {
    const aLatest = latestByWorkspace.get(aId);
    const bLatest = latestByWorkspace.get(bId);
    if ((aLatest !== undefined) !== (bLatest !== undefined)) return aLatest !== undefined ? -1 : 1;
    if (aLatest !== undefined && bLatest !== undefined && aLatest.updatedAt !== bLatest.updatedAt) {
      return bLatest.updatedAt - aLatest.updatedAt;
    }
    const aPos = a.position ?? Number.MAX_SAFE_INTEGER;
    const bPos = b.position ?? Number.MAX_SAFE_INTEGER;
    if (aPos !== bPos) return aPos - bPos;
    return a.name.localeCompare(b.name) || (aId < bId ? -1 : aId > bId ? 1 : 0);
  });
  const workspaceDenom = orderedWorkspaces.length + 1;
  for (let i = 0; i < orderedWorkspaces.length; i += 1) {
    const entry = orderedWorkspaces[i];
    if (entry === undefined) continue;
    const [wsId, ws] = entry;
    const title = ws.name.trim() === "" ? wsId : ws.name;
    const latest = latestByWorkspace.get(wsId);
    const latestTitle = latest === undefined ? undefined : displayTitle(latest);
    const detail =
      latestTitle === undefined
        ? strings.shell.palette.workspaceEmpty
        : strings.shell.palette.workspaceLatest(latestTitle);
    const names = words([title, title.replace(/[-_]+/g, " ")]);
    const search = words([...names, wsId, ...(ws.folders?.map((f) => f.name) ?? [])]);
    result.push(
      Object.freeze({
        kind: "workspace",
        id: wsId,
        title,
        detail,
        latestThreadId: latest?.id,
        latestTitle,
        threadCount: activeCountByWorkspace.get(wsId) ?? 0,
        updatedAt: latest?.updatedAt ?? 0,
        rank: 58 + i / workspaceDenom,
        keys: none,
        names,
        search,
      }),
    );
  }
  const sorted = [...index.threads].sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1));
  let activeIndex = 0;
  let archivedIndex = 0;
  for (const t of sorted) {
    const title = displayTitle(t);
    const ws = index.workspaces.get(t.workspaceId);
    const workspace = ws?.name ?? "";
    const queueTag =
      t.queue === undefined ? "" : strings.shell.threads.queueBadge(queueDepth(t.queue), t.queue.lagging);
    const detail = queueTag === "" ? workspace : workspace === "" ? queueTag : `${workspace} · ${queueTag}`;
    const archived = isArchived(t);
    const rank = archived ? 90 + archivedIndex++ : activeIndex < 5 ? 50 + activeIndex++ : 90 + activeIndex++;
    const names = words([title, t.id]);
    const search = words([
      ...names,
      workspace,
      ...(ws?.folders?.map((f) => f.name) ?? []),
      t.harness?.id ?? "",
      t.harness?.kind ?? "",
      t.harness?.account ?? "",
      ...(t.queue === undefined
        ? []
        : ["queued", ...(t.queue.lagging ? ["lagging", "behind", "slow", "backlog"] : [])]),
    ]);
    result.push(
      Object.freeze({
        kind: "thread",
        id: t.id,
        title,
        detail,
        workspace,
        updatedAt: t.updatedAt,
        archived,
        tags: t.tags ?? none,
        rank,
        keys: none,
        names,
        search,
      }),
    );
  }
  return Object.freeze(result);
}

const filters = new Map<string, Shelf>([
  [">", "commands"],
  [":", "commands"],
  ["@", "threads"],
]);
export function parsePaletteQuery(text: string, shelf: Shelf) {
  const trimmed = text.slice(0, 256).trim();
  const filter = filters.get(trimmed.charAt(0));
  // UI-2081. Only a search that starts with `#` looks at tags.
  const byTag = parseTagQuery(trimmed);
  const query = byTag ? byTag.words : filter ? trimmed.slice(1).trim() : trimmed;
  const tokens = Array.from(query.matchAll(/"([^"]*)"?|([^\s"]+)/g), (m) =>
    Object.freeze({ word: normal(m[1] ?? m[2] ?? ""), literal: m[1] !== undefined }),
  ).filter((t) => t.word);
  return Object.freeze({
    shelf: byTag ? ("tags" as const) : (filter ?? shelf),
    tags: byTag?.tags ?? none,
    terms: Object.freeze(tokens),
    /** What the conversations are searched for: the words without the tags. */
    words: query.replaceAll('"', "").trim(),
    /** Everything typed after the filter: empty while nothing narrows the list. */
    search: (byTag ? trimmed.slice(1) : query).replaceAll('"', "").trim(),
  });
}
type Query = ReturnType<typeof parsePaletteQuery>;

function accepts(item: Choice, { shelf, tags }: Query) {
  if (shelf === "tags") return item.kind === "thread" && hasTags(item, tags);
  switch (item.kind) {
    case "command":
      return shelf === "commands" || shelf === "all";
    case "view":
      return shelf === "views" || shelf === "all";
    case "workspace":
      return shelf === "workspaces" || shelf === "all";
    case "thread":
      return item.archived ? shelf === "archive" : shelf === "threads" || shelf === "all";
  }
}
/** A search by tag shows which tags each thread has. */
function tagged(item: Choice): Choice {
  if (item.kind !== "thread") return item;
  return Object.freeze({ ...item, detail: [item.detail, tagLabel(item.tags)].filter(Boolean).join(" · ") });
}
/** Prefer contiguous matches. Short fuzzy matches only apply to names, never a long description. */
function score(item: Choice, query: Query, fuzzy: boolean) {
  // UI-2081. A whole tag goes before one that only starts so.
  const own = item.kind === "thread" ? item.tags : none;
  let sum = query.tags.filter((tag) => tag !== "" && !own.includes(tag)).length;
  for (const { word, literal } of query.terms) {
    if (item.names.includes(word)) continue;
    if (item.names.some((n) => n.startsWith(word))) sum += 1;
    else if (item.names.some((n) => n.includes(word))) sum += 2;
    else if (item.search.some((n) => n.includes(word))) sum += 4;
    else if (item.kind === "workspace" && isWorkspaceKeyword(word, literal)) sum += 4;
    else if (fuzzy && !literal && word.length >= 2 && item.names.some((n) => subsequence(n, word))) sum += 8;
    else return undefined;
  }
  return sum;
}
function subsequence(text: string, word: string) {
  let at = 0;
  for (const c of word) {
    const found = text.indexOf(c, at);
    if (found < 0) return false;
    at = found + c.length;
  }
  return true;
}
export function filterChoices(
  index: readonly Choice[],
  query: Query,
  snippets: ReadonlyMap<string, string>,
): readonly Choice[] {
  const scored: { value: Choice; order: number }[] = [];
  const offered = index
    .filter((item) => accepts(item, query))
    .map((item) => (query.shelf === "tags" ? tagged(item) : item));
  for (const item of offered) {
    if (item.kind === "thread" && query.shelf === "all" && !query.search && item.rank >= 90) continue;
    if (item.kind === "workspace" && query.shelf === "all" && !query.search) continue;
    const order = score(item, query, false);
    const threadSnippet = item.kind === "thread" && query.words ? snippets.get(item.id) : undefined;
    if (order !== undefined) {
      if (item.kind === "thread" && threadSnippet !== undefined) {
        scored.push({
          order,
          value: Object.freeze({ ...item, detail: threadSnippet, matchedConversation: true }),
        });
      } else {
        scored.push({ order, value: item });
      }
    } else if (item.kind === "thread" && threadSnippet !== undefined) {
      scored.push({
        order: 6,
        value: Object.freeze({ ...item, detail: threadSnippet, matchedConversation: true }),
      });
    }
  }
  if (!scored.length && query.terms.length) {
    for (const item of offered) {
      const order = score(item, query, true);
      if (order !== undefined) scored.push({ order, value: item });
    }
  }
  scored.sort(
    (a, b) =>
      a.order - b.order ||
      a.value.rank - b.value.rank ||
      (a.value.kind === "command" ? a.value.title.localeCompare(b.value.title) : 0),
  );
  return Object.freeze(scored.map((s) => s.value));
}
