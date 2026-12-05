/**
 * A thread's tool list (AGT-500..AGT-505): `threads.create { tools }` and a prompt job's `tools` name the only tools a
 * thread's session gets, by the names the model sees. The kernel checks a list before it creates the thread
 * (`checkToolList`): every name must be one of {@link THREAD_TOOL_NAMES} (the tools a thread host may register itself,
 * whether or not this daemon offers them now: `ast_grep` needs its binary, `codemode` the workspace's setting), a tool
 * the workspace declares (`ctx.agents.tool`) or an MCP tool (`mcp__<server>__<tool>`, known only once its server
 * answered). pi's patterns (`*`) and modifiers (`+name`, `-name`) are refused: a list is exact names.
 *
 * The thread host hands the list to pi as its tool allowlist (`pi/session.ts`): tools outside it are never registered,
 * so neither the model, a `codemode` script nor an extension's `executeTool` reaches them.
 */

import type { ThreadInit } from "../contracts.ts";

/** The tools a thread host may register itself, by the names the model sees. */
export const THREAD_TOOL_NAMES: readonly string[] = [
  // pi's file and shell tools, and its search tools (AGT-410).
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  // pi's scripts calling the other tools (AGT-412).
  "codemode",
  // omfp's own tools.
  "omfp_call",
  "omfp_thread_wait",
  "omfp_eval",
  "omfp_card",
  "ask",
  "todo",
  "task",
  "task_wait",
  "job_start",
  "job_progress",
  "job_wait",
  "web_search",
  "ast_grep",
  "ast_edit",
  // pi's MCP resource tools.
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
];

/** The prefix of MCP server tools: `mcp__<server>__<tool>`. */
export const MCP_TOOL_PREFIX = "mcp__";

/** A tool name: no pattern, no modifier. */
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/**
 * `tools` checked for a workspace declaring the tools `declared`: the list without its duplicates, in its order, or why
 * it is no valid list.
 */
export function checkToolList(
  tools: readonly unknown[],
  declared: readonly string[],
): { tools: string[] } | { error: string } {
  const known = new Set([...THREAD_TOOL_NAMES, ...declared]);
  const names: string[] = [];
  for (const name of tools) {
    if (typeof name !== "string" || !NAME.test(name)) {
      return { error: `\`tools\` takes exact tool names, not ${JSON.stringify(name)}` };
    }
    if (!known.has(name) && !(name.startsWith(MCP_TOOL_PREFIX) && name.length > MCP_TOOL_PREFIX.length)) {
      const all = [...known].sort().join(", ");
      return { error: `unknown tool \`${name}\`: a thread's tools are ${all}, or MCP tools \`mcp__<server>__<tool>\`` };
    }
    if (!names.includes(name)) names.push(name);
  }
  return { tools: names };
}

/** The tools of a thread limited to `limit` too (a parent's list for its child): those of `tools` also in `limit`. */
export function narrowTools(tools: readonly string[] | null, limit: readonly string[] | null): string[] | null {
  if (limit === null) return tools === null ? null : [...tools];
  if (tools === null) return [...limit];
  return tools.filter((name) => limit.includes(name));
}

/** The MCP servers a list names a tool of (`mcp__<server>__…`). */
export function mcpServersOf(tools: readonly string[]): Set<string> {
  const servers = new Set<string>();
  for (const name of tools) {
    if (!name.startsWith(MCP_TOOL_PREFIX)) continue;
    const rest = name.slice(MCP_TOOL_PREFIX.length);
    const end = rest.indexOf("__");
    if (end > 0) servers.add(rest.slice(0, end));
  }
  return servers;
}

/** A session's tool allowlist (AGT-500): the thread's list, a child's kind's tools narrowed to it; else none. */
export function toolAllowlist(init: ThreadInit): string[] | undefined {
  if (init.tools === undefined) return undefined;
  const kind = init.agent?.tools ?? null;
  return kind === null ? [...init.tools] : kind.filter((name) => init.tools?.includes(name));
}
