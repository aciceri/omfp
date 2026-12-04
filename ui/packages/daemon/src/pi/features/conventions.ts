/**
 * What the daemon tells a thread's agent about omfp (AGT-340, AGT-507): before every run (pi's `before_agent_start`),
 * the thread host asks the kernel for the workspace's facts (`agents.context`) and adds
 *
 * - a system prompt section `omfp`: the workspace conventions (its folder, where the rules of the projects it holds are,
 *   the thread's `local://` folder), the widgets note (init files, views, widgets, mounts, cards, the check loop, jobs,
 *   notifications) and the control note (the thread's id, `omfp_call` and its catalogue, `omfp_thread_wait`, thread
 *   links, child threads and `thread://`), then the prompt the workspace's `ctx.agents.context({ prompt })` adds;
 * - project context files beyond pi's own (the workspace folder's and its ancestors'): none by default (`self`); the
 *   `AGENTS.md` (pi's candidates) of each visible top-level folder for `top-level`; the listed files for a list; one
 *   file per path and per content. The repositories and folders a workspace holds keep their own `AGENTS.md`, which
 *   the agent is told to read before working in them: loading them all into every thread's prompt grows it with each
 *   folder added, and pi re-sends the whole section whenever one comes or goes.
 *
 * A thread with a tool list (AGT-501, AGT-502) gets the section only when the list has `omfp_call`, and nothing at all
 * with an empty list.
 *
 * `before_agent_start` rather than the resource loader: the registry changes whenever the init files reload, and the
 * next run sees it without restarting the session. pi persists the resulting system prompt in the session as a
 * `system` message (the UI does not show it).
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CALL_TOOL } from "../../features/agents/catalog.ts";
import { type AgentContext, AgentMethods } from "../../features/agents/contract.ts";
import type { ThreadFeature } from "../feature.ts";
import { toolAllowlist } from "../tool-names.ts";

/** pi's context file names, in its order of preference (one per folder). */
const CONTEXT_FILES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

/** Name of the system prompt section the conventions fill. */
export const SECTION = "omfp";

/** The workspace conventions (part of AGT-340): where the agent works and what it shares. */
function workspaceNote(context: AgentContext): string {
  const { name, id, path } = context.workspace;
  return [
    "# omfp workspace",
    "",
    `You work in the omfp workspace "${name}" (ID: ${id}), the folder ${path} (your working directory).`,
    "- Before working in a repository or folder of the workspace, read its `AGENTS.md` (or `CLAUDE.md`) and those of",
    "  the subfolders you work in, when they have one: they hold that project's rules, on top of the workspace's.",
    "",
    "- `local://<name>` (with read, write and edit) is this thread's shared artifacts folder: plans, notes, reports to",
    "  hand subagents or keep for later; your subagents share it.",
    "- `omfp://docs` indexes omfp's docs for agents, one short page per topic (read it with read; open only the",
    "  topics you need).",
  ].join("\n");
}

/** The widgets note (part of AGT-340): init files, views, widgets, mounts, cards, the check loop. */
function widgetsNote(context: AgentContext): string {
  const init = `${context.workspace.path}/.omfp/init.ts`;
  return [
    "# omfp widgets",
    "",
    "The user's omfp window shows this workspace through views of React widgets that you can write and arrange too.",
    `- Declarations live in code: ${init} (and the user's init file) default-exports \`apply(ctx)\`, which declares`,
    "  views (`ctx.views.define(id, { title, layout })`), widgets (`ctx.widgets.define(name, path)`), keys",
    "  (`ctx.keys.bind(keys, command, ...args)`), jobs (`ctx.jobs.define`), methods (`ctx.methods.define`), the",
    "  agents' context, tools, URI schemes and file readers (`ctx.agents.context`, `.tool`, `.uri`, `.reader`). The",
    "  user's init file usually loads the default flavor (threads column, keys, ready widgets as omfp:<name>,",
    "  https:// pr:// issue:// and archive, SQLite, JSON, PDF and notebook files for read; omfp://docs/flavor).",
    "  Editing it does nothing until it reloads: call `workspaces.reload_init`",
    "  with omfp_call. omfp_eval runs code in the same live host for experiments that vanish on restart; there",
    "  `ctx.call(method, params)` reaches every daemon method (omfp://protocol/methods). Details: omfp://docs/init.",
    '- Keep the core view\'s chat column, `["col", {}, "omfp:header", ["tabs", {"id": "main"}, …"omfp:chat"]]`, in',
    "  every view: the header shows the thread's title, state and model, and the files the user opens become the main",
    "  slot's tabs (without it they float in a panel).",
    "- Widgets: a module with a default-exported React component; it imports only react, react/jsx-runtime,",
    "  react-dom, omfp/sdk, omfp/kit and files of its folder. Controls come from omfp/kit, never native <select>,",
    "  <input type=checkbox|radio|range|date|color> or <datalist>. Core sources: omfp://widgets/builtin.",
    "- Show a widget now with omfp_call views.mount { id, widget | code, props?, view?, place?, panel? };",
    "  views.mount_update { id, props } drives it, views.unmount { id } removes it. A mount lasts until the init files",
    "  reload: declare in init.ts what should stay (omfp://docs/views).",
    "- Verify in the user's window, through omfp_call: workspaces.check (type-check of the init files and widgets,",
    "  dry run of the init files, every widget rendered out of sight) → windows.list, windows.state { windowId } (views, commands, errors) →",
    '  windows.run { command: "view.switch", args: ["<view>"] } to show a view → windows.state again',
    "  (omfp://docs/checking).",
    "- Cards: content of one moment of the conversation (a chart, a question with its own controls) goes in a card,",
    "  omfp_card { widget | code, props?, title?, wait? }, drawn in your tool call in the chat. A question with a few",
    "  answers goes in ask (an HTML form). Details: omfp://docs/cards.",
    "- Phones too: views and widgets must also work in the narrow (under 1100 px) and mobile (under 700 px) layouts.",
    "- Notify the user with omfp_call agents.notify { title, body } when a long task finished or you need them; once",
    "  per occasion, never for progress.",
    "- When something would read better as a visualization or controls, propose a widget in one sentence and build it",
    "  only after the user agrees. Read omfp://docs/widgets before writing one, and omfp://docs/jobs before",
    "  scheduling or keeping something running.",
  ].join("\n");
}

/** The control note (part of AGT-340): driving omfp through its protocol. */
function controlNote(context: AgentContext): string {
  return [
    "# omfp control",
    "",
    `You can drive omfp as the user's windows do, through every protocol method; your thread id is ${context.threadId}.`,
    "- omfp_call { method, params } calls one, e.g. threads.list, threads.create { workspace: { id }, title, prompt },",
    "  thread.prompt; omfp://protocol/methods lists them all, omfp://protocol/methods/<name> gives one's types.",
    "- omfp_thread_wait { threadId } waits until another thread is done or needs the user and answers its last",
    "  reply: use it instead of polling.",
    "- When you mention another thread, link it as [<title>](omfp://thread/<id>): a click in the user's window selects",
    "  it.",
    "- Each subagent `task` starts is a child thread of yours, nested under yours in the user's window; steer a running",
    "  child with omfp_call thread.steer { threadId, text } and read its transcript with `read thread://<id>`",
    "  (`thread://` lists your children). `read job://<id-or-name>` reads one of your background jobs (`job://` lists",
    "  them).",
    "- Results of your subagents and background jobs reach you as messages, also after your turn ended: with nothing",
    "  else to do, end your turn rather than wait in task_wait or job_wait; wait only when your next step needs it.",
  ].join("\n");
}

/** The conventions text of `context` (the system prompt section). */
export function conventions(context: AgentContext): string {
  const parts = [workspaceNote(context), widgetsNote(context), controlNote(context)];
  if (context.prompt !== undefined && context.prompt.trim() !== "") parts.push(context.prompt.trim());
  return parts.join("\n\n");
}

/** The context file of `dir` as pi picks it; `undefined` without one. */
function contextFileOf(dir: string): { path: string; content: string } | undefined {
  for (const name of CONTEXT_FILES) {
    const path = join(dir, name);
    if (existsSync(path) && statSync(path).isFile()) return { path, content: readFileSync(path, "utf8") };
  }
  return undefined;
}

/**
 * The context files `context` adds: each named folder's, then each listed file, those unreadable left out,
 * none whose content one before it (or one of `known`, pi's own) has already.
 */
export function contextFiles(
  context: AgentContext,
  known: readonly { content: string }[] = [],
): { path: string; content: string }[] {
  const files = context.agentsDirs.flatMap((dir) => contextFileOf(dir) ?? []);
  for (const path of context.agentsFiles) {
    if (existsSync(path) && statSync(path).isFile()) files.push({ path, content: readFileSync(path, "utf8") });
  }
  const contents = new Set(known.map((file) => file.content));
  return files.filter((file) => {
    if (contents.has(file.content)) return false;
    contents.add(file.content);
    return true;
  });
}

export const conventionsFeature: ThreadFeature = {
  name: "conventions",
  extension(pi, host) {
    const listed = toolAllowlist(host.init);
    // A thread without tools is told nothing of omfp nor of its workspace's folders (AGT-501).
    if (listed?.length === 0) return;
    pi.on("before_agent_start", async (event) => {
      const context = (await host.callKernel(AgentMethods.context, {})) as AgentContext;
      const options = event.systemPromptOptions;
      // The conventions are about driving omfp: a tool list without `omfp_call` gets none (AGT-502).
      if (listed === undefined || listed.includes(CALL_TOOL)) options.sections[SECTION] = conventions(context);
      const known = new Set(options.contextFiles.map((file) => file.path));
      for (const file of contextFiles(context, options.contextFiles)) {
        if (!known.has(file.path)) {
          known.add(file.path);
          options.contextFiles.push(file);
        }
      }
    });
  },
};
