/** UI-462, UI-1775. Phones retain the same groups as which-key. Search on desktop uses relevance order. */
import { commandGroup, KEY_GROUPS } from "../keymap/which-key.ts";
import { strings } from "../strings/index.ts";
import type { Choice, parsePaletteQuery } from "./palette-model.ts";

const text = strings.shell.palette;
type Query = ReturnType<typeof parsePaletteQuery>;
const phoneOrder = ["pinned", "recent", "suggested", ...KEY_GROUPS, "workspaces", "view", "chats"];
function groupOf(item: Choice, phone: boolean, shelf: Query["shelf"]) {
  if (shelf === "tags") return { key: "chats", title: text.taggedChats };
  if (item.kind === "workspace") return { key: "workspaces", title: text.shelves.workspaces };
  if (item.kind === "thread")
    return { key: "chats", title: item.archived ? text.pastChats : shelf === "all" ? text.chats : text.activeChats };
  if (item.kind === "view") return { key: "view", title: text.shelves.views };
  if (
    item.section === "pinned" ||
    item.section === "recent" ||
    (item.section === "suggested" && (!phone || shelf === "all"))
  )
    return { key: item.section, title: text[item.section] };
  if (phone) {
    const key = commandGroup(item.id);
    return { key, title: strings.shell.commandsSheet.groups[key] };
  }
  return { key: "commands", title: text.shelves.commands };
}
interface Group {
  readonly key: string;
  readonly title: string;
  readonly rows: readonly Choice[];
}
export function grouped(rows: readonly Choice[], phone: boolean, query: Query): readonly Group[] {
  if (query.search && !phone) return Object.freeze([Object.freeze({ key: "matches", title: text.matches, rows })]);
  const groups = new Map<string, { key: string; title: string; rows: Choice[] }>();
  for (const item of rows) {
    const group = groupOf(item, phone, query.shelf);
    const bucket = groups.get(group.key) ?? { ...group, rows: [] };
    bucket.rows.push(item);
    groups.set(group.key, bucket);
  }
  const result = [...groups.values()];
  if (phone && !query.search) {
    result.sort((a, b) => phoneOrder.indexOf(a.key) - phoneOrder.indexOf(b.key));
    for (const g of result)
      if (g.key !== "recent" && g.key !== "chats" && g.key !== "workspaces" && g.key !== "suggested")
        g.rows.sort((a, b) => a.title.localeCompare(b.title));
  }
  return Object.freeze(result.map((group) => Object.freeze({ ...group, rows: Object.freeze(group.rows) })));
}
