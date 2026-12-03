/**
 * The agent kinds a `task` call may run (#396): definitions in Claude Code's agent format, a Markdown file whose
 * frontmatter has `name`, `description`, optional `tools` (comma-separated or a list; Claude Code's tool names map to
 * pi's) and optional `model` (`provider/id`, a model id of the parent's provider, `inherit`, or a Claude alias such as
 * `sonnet`), and whose body is the agent's system prompt, appended to pi's own.
 *
 * Sources, first wins by name: the workspace's `.omfp/agents/*.md` (`project`), the user's `<config>/agents/*.md`
 * (`user`, `~/.config/omfp-next/agents` by default; the kernel says where, `subagents.user_dir`), then the bundled `task`, `scout` and `reviewer` (`bundled`,
 * `ui/packages/daemon/agents/*.md`). Files are read on every discovery, so an agent added during a session is usable by
 * the next `task` call; a file that does not parse is skipped.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import reviewerAgent from "../../../../agents/reviewer.md" with { type: "text" };
import scoutAgent from "../../../../agents/scout.md" with { type: "text" };
import taskAgent from "../../../../agents/task.md" with { type: "text" };

/** Where a definition comes from, as the UI's subagent events name it. */
export type AgentSource = "bundled" | "user" | "project";

/** One agent kind. */
export interface AgentDefinition {
  name: string;
  description: string;
  /** pi tool names the agent may use; `undefined` inherits the parent's tool set. */
  tools: string[] | undefined;
  /** The model selector of its frontmatter; `undefined` inherits the parent's model. */
  model: string | undefined;
  systemPrompt: string;
  source: AgentSource;
  /** The definition's file; `undefined` for bundled agents. */
  file: string | undefined;
}

/** The agent `task` runs when an item names none. */
export const DEFAULT_AGENT = "task";

/** Claude Code's tool names whose pi tool has another name. */
const TOOL_ALIASES: Readonly<Record<string, string>> = { glob: "find", multiedit: "edit" };

/** The directory of a workspace's agent definitions. */
export function projectAgentsDir(cwd: string): string {
  return join(cwd, ".omfp", "agents");
}

/** Every agent kind usable in workspace `cwd` with the user's definitions in `userDir`, by name, in precedence order. */
export function discoverAgents(cwd: string, userDir: string | undefined): Map<string, AgentDefinition> {
  const agents = new Map<string, AgentDefinition>();
  const add = (definition: AgentDefinition | undefined) => {
    if (definition !== undefined && !agents.has(definition.name)) agents.set(definition.name, definition);
  };
  for (const definition of readDir(projectAgentsDir(cwd), "project")) add(definition);
  if (userDir !== undefined) for (const definition of readDir(userDir, "user")) add(definition);
  for (const text of [taskAgent, scoutAgent, reviewerAgent]) add(parseAgent(text, "bundled", undefined));
  return agents;
}

/** The definitions of the `*.md` files of `dir`, by file name; none when the directory does not exist. */
function readDir(dir: string, source: AgentSource): AgentDefinition[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".md"));
  } catch {
    return [];
  }
  return names.sort().flatMap((name) => {
    const file = join(dir, name);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return [];
    }
    const definition = parseAgent(text, source, file);
    return definition === undefined ? [] : [definition];
  });
}

/** The definition in `text`; `undefined` without a valid frontmatter `name` and `description`. */
export function parseAgent(text: string, source: AgentSource, file: string | undefined): AgentDefinition | undefined {
  let parsed: { frontmatter: Record<string, unknown>; body: string };
  try {
    parsed = parseFrontmatter(text);
  } catch {
    return undefined;
  }
  const { frontmatter, body } = parsed;
  const name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
  const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  if (!/^[A-Za-z0-9_-]+$/.test(name) || description === "") return undefined;
  const model = typeof frontmatter.model === "string" ? frontmatter.model.trim() : "";
  return {
    name,
    description,
    tools: toolNames(frontmatter.tools),
    model: model === "" || model === "inherit" ? undefined : model,
    systemPrompt: body.trim(),
    source,
    file,
  };
}

/** pi's names of a frontmatter `tools` value; `undefined` when absent (inherit). */
function toolNames(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const entries = typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : [];
  const names = entries.flatMap((entry) => {
    if (typeof entry !== "string") return [];
    const name = entry.trim().toLowerCase();
    return name === "" ? [] : [TOOL_ALIASES[name] ?? name];
  });
  return [...new Set(names)];
}
