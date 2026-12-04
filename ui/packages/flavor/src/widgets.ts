/**
 * The flavor's ready widgets, each a folder of `src/widgets/` written like an agent widget (value imports only from
 * `react`, `omfp/sdk`, `omfp/kit` and its own folder, AGT-021), declared under its name (`ctx.widgets.define`): a view
 * places one as `omfp:<name>` (a workspace widget of that name takes the place of the built-in, AGT-022) or as
 * `<name>`, and `widgets.copy` copies its folder into a workspace to change it.
 */

import { fileURLToPath } from "node:url";
import type { Context } from "../../daemon/src/workspace/api.ts";

/** The widgets, by name: the folder of each under `src/widgets/` and its entry file. */
export const WIDGETS: Readonly<Record<string, string>> = {
  activity: "activity/index.ts",
  background: "background/index.ts",
  canvas: "canvas/index.ts",
  changes: "changes/index.ts",
  debug: "debug/index.ts",
  jobs: "jobs/index.ts",
  mcp: "mcp/index.ts",
  rail: "rail/index.ts",
  terminal: "terminal/index.tsx",
  todos: "todos/index.ts",
  tree: "tree/index.ts",
  web: "web/index.ts",
  workspace: "workspace/index.ts",
};

/** What `widgets` takes: the names to leave out. */
export interface WidgetsOptions {
  exclude?: readonly string[];
}

/** The absolute path of widget `name`'s entry file. */
export function widgetEntry(name: string): string {
  const entry = WIDGETS[name];
  if (entry === undefined) throw new Error(`@omfp/flavor has no widget ${name}`);
  return fileURLToPath(new URL(`./widgets/${entry}`, import.meta.url));
}

/** Declares the widgets but those `options.exclude` names. */
export function widgets(ctx: Context, options: WidgetsOptions = {}): void {
  const excluded = new Set(options.exclude ?? []);
  for (const name of Object.keys(WIDGETS)) {
    if (!excluded.has(name)) ctx.widgets.define(name, widgetEntry(name));
  }
}
