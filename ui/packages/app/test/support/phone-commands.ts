/** Narrow the real palette to its command groups for phone content assertions. */
import { grouped } from "../../src/frame/commands-sheet.ts";
import { buildChoices, filterChoices, parsePaletteQuery } from "../../src/frame/palette-model.ts";
import type { Command } from "../../src/sdk/commands.ts";
export function sheetGroups(commands: readonly Command[], scopes: readonly string[], search: string) {
  const items = buildChoices({
    commands,
    scopes,
    phone: true,
    threads: [],
    workspaces: new Map(),
    views: [],
    recent: [],
    bindings: [],
  });
  const query = parsePaletteQuery(search, "commands");
  return grouped(filterChoices(items, query, new Map()), true, query).map(({ key, rows }) => ({
    group: key,
    commands: rows.filter((r) => r.kind === "command"),
  }));
}
