/**
 * `@omfp/flavor`: omfp's default flavor, everything opinionated over the minimal core, as one cordis plugin the starter
 * `init.ts` loads:
 *
 * ```ts
 * import flavor from "@omfp/flavor";
 * export default (ctx) => {
 *   ctx.plugin(flavor, { web: { private: false } });
 * };
 * ```
 *
 * Its parts, each an option (`false` leaves it out, an object configures it) and each exported as its own plugin for a
 * fork to pick from:
 *
 * - `layout` (`layout.ts`): the default view and the shell's slots (threads column, view tabs, phone bar);
 * - `keys` (`keys.ts`): vim-style moves, the `Space` leader, the composer's readline keys;
 * - `settings` (`settings.ts`): omfp's own look, Crush and Synth;
 * - `widgets` (`widgets.ts`): the ready widgets (terminal, jobs, todos, changes, …), as `omfp:<name>`;
 * - `fileViewers` (`file-viewers/`): previews of Markdown, CSV/TSV, JSON/JSONC and YAML in opened files;
 * - `web` (`web.ts`): `https://` and `http://` pages for agents' `read`, as Markdown;
 * - `git` (`git.ts`): the Git provider and the changes widget's root discovery;
 * - `github` (`github.ts`): `pr://` and `issue://` through `gh`;
 * - `readers` (`readers/`): file readers for agents' `read` — archives, SQLite, JSON through jq, PDF text,
 *   notebooks — each `false` or its options;
 * - `activity` (`activity.ts`): each workspace's log of what its agents did through omfp (`activity.list`, shown by
 *   `omfp:activity`), `{ keep }` entries in the plugin's data folder;
 * - `longTasks` (`long-tasks.ts`): what the workspace's agents are told about reporting long tasks (AGT-510);
 * - `predict` (`predict.ts`): the composer's word completion (`prompts.predict_word`), learned from the prompts the
 *   user sent;
 * - `live` (`live/`): live voice with Codex realtime, `{ voice, endpoint }`: the composer's mic and live panel, and the
 *   call that hands the voice's requests to the thread's agent.
 *
 * Load it from the user's init file: the layout, keys and look then reach every window daemon-wide, and the URI
 * schemes, the file readers, the activity log, long-task guidance and word completion reach every workspace (they
 * load in workspace hosts only, `inject: ["omfp"]`); live voice runs daemon-wide in the user host (`inject: ["auth"]`).
 */

import type { Context } from "@omfp/daemon/workspace";
import { type ActivityOptions, activity } from "./activity.ts";
import { fileViewersPlugin } from "./file-viewers/index.ts";
import { gitPlugin } from "./git.ts";
import { type GithubOptions, github } from "./github.ts";
import { keys } from "./keys.ts";
import { type LayoutOptions, layout } from "./layout.ts";
import { claudeSpeechPlugin } from "./live/claude-speech.ts";
import { type LiveOptions, live } from "./live/index.ts";
import { longTasksPlugin } from "./long-tasks.ts";
import { type PredictOptions, predict } from "./predict.ts";
import {
  type ArchiveOptions,
  type JsonOptions,
  type NotebookOptions,
  type PdfOptions,
  type ReadersOptions,
  readers,
  type SqliteOptions,
} from "./readers/index.ts";
import { settings } from "./settings.ts";
import { type WebOptions, web } from "./web.ts";
import { type WidgetsOptions, widgets } from "./widgets.ts";

export { fileViewersPlugin } from "./file-viewers/index.ts";
export { gitPlugin } from "./git.ts";
export { BINDINGS, type FlavorBinding } from "./keys.ts";
export { DEFAULT_LAYOUT, type LayoutOptions, SLOTS, type SlotName } from "./layout.ts";
export type { LiveThread, LiveVoice } from "./live/types.ts";
export { braveVoiceSearch } from "./live/voice-search-brave.ts";
export { longTasksPlugin } from "./long-tasks.ts";
export { THREADS, UI } from "./settings.ts";
export type { ActivityEntry, ActivityPage, ListActivityParams } from "./widgets/activity/types.ts";
export { WIDGETS, type WidgetsOptions, widgetEntry } from "./widgets.ts";
export type {
  ActivityOptions,
  ArchiveOptions,
  GithubOptions,
  JsonOptions,
  LiveOptions,
  NotebookOptions,
  PdfOptions,
  PredictOptions,
  ReadersOptions,
  SqliteOptions,
  WebOptions,
};

/** The flavor's options: one per part; `false` leaves it out. */
export interface FlavorOptions {
  layout?: boolean | LayoutOptions;
  keys?: boolean;
  settings?: boolean;
  widgets?: boolean | WidgetsOptions;
  fileViewers?: boolean;
  web?: boolean | WebOptions;
  git?: boolean;
  github?: boolean | GithubOptions;
  readers?: boolean | ReadersOptions;
  activity?: boolean | ActivityOptions;
  longTasks?: boolean;
  predict?: boolean | PredictOptions;
  live?: boolean | LiveOptions;
}

/** A part's options: `undefined` (default on) and `true` its defaults, an object those, `false` off. */
function optionsOf<T extends object>(value: boolean | T | undefined): T | undefined {
  if (value === false) return undefined;
  return value === true || value === undefined ? ({} as T) : value;
}

/** The layout part. */
export const layoutPlugin = { name: "flavor-layout", apply: layout };
/** The keys part. */
export const keysPlugin = { name: "flavor-keys", apply: keys };
/** The settings part. */
export const settingsPlugin = { name: "flavor-settings", apply: settings };
/** The widgets part. */
export const widgetsPlugin = { name: "flavor-widgets", apply: widgets };
/** The `https://` and `http://` part; workspace hosts only. */
export const webPlugin = { name: "flavor-web", inject: ["omfp"], apply: web };
/** The `pr://` and `issue://` part; workspace hosts only. */
export const githubPlugin = { name: "flavor-github", inject: ["omfp"], apply: github };
/** The file readers part (archives, SQLite, JSON, PDF, notebooks); workspace hosts only. */
export const readersPlugin = { name: "flavor-readers", inject: ["omfp"], apply: readers };
/** The activity log part; workspace hosts only. */
export const activityPlugin = { name: "flavor-activity", inject: ["omfp"], apply: activity };
/** The word completion part; workspace hosts only. */
export const predictPlugin = { name: "flavor-predict", inject: ["omfp"], apply: predict };
export { claudeSpeechPlugin };

/** The live voice part; the user host only. */
export const livePlugin = { name: "flavor-live", inject: ["auth"], apply: live };

function apply(ctx: Context, options: FlavorOptions = {}): void {
  const layoutOptions = optionsOf(options.layout);
  if (layoutOptions !== undefined) ctx.plugin(layoutPlugin, layoutOptions);
  if (options.keys !== false) ctx.plugin(keysPlugin);
  if (options.settings !== false) ctx.plugin(settingsPlugin);
  const widgetsOptions = optionsOf(options.widgets);
  if (widgetsOptions !== undefined) ctx.plugin(widgetsPlugin, widgetsOptions);
  if (options.fileViewers !== false) ctx.plugin(fileViewersPlugin);
  const webOptions = optionsOf(options.web);
  if (webOptions !== undefined) ctx.plugin(webPlugin, webOptions);
  if (options.git !== false) ctx.plugin(gitPlugin);
  const githubOptions = optionsOf(options.github);
  if (githubOptions !== undefined) ctx.plugin(githubPlugin, githubOptions);
  const readersOptions = optionsOf(options.readers);
  if (readersOptions !== undefined) ctx.plugin(readersPlugin, readersOptions);
  const activityOptions = optionsOf(options.activity);
  if (activityOptions !== undefined) ctx.plugin(activityPlugin, activityOptions);
  if (options.longTasks !== false) ctx.plugin(longTasksPlugin);
  const predictOptions = optionsOf(options.predict);
  if (predictOptions !== undefined) ctx.plugin(predictPlugin, predictOptions);
  const liveOptions = optionsOf(options.live);
  if (liveOptions !== undefined) ctx.plugin(livePlugin, liveOptions);
  // The user init also runs in every workspace host, where pi gets its plugin tools (DMN-1611).
  if (liveOptions?.claude !== undefined) ctx.plugin(claudeSpeechPlugin);
}

/** The flavor: `ctx.plugin(flavor, options)`. */
export default { name: "flavor", apply };
