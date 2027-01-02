/**
 * The method catalogue (AGT-347): what `omfp_call` accepts, served as `omfp://protocol/methods` (one line per method
 * with its description) and `omfp://protocol/methods/<name>` (its description and the TypeScript
 * declarations of its params and result, with every protocol type they use, from `@omfp/protocol`'s generated types:
 * the same facts as the JSON Schemas they are generated from). Only the methods this daemon defines are listed; the
 * methods that need a window's connection are left out.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { METHODS } from "@omfp/protocol";
import { CONNECTION_ONLY } from "../../kernel/principals.ts";
import { RpcFailure } from "../../rpc.ts";
import { METHOD_DESCRIPTIONS } from "./descriptions.ts";

/** Host URI listing the methods; `<METHODS_URL>/<name>` reads one. */
export const METHODS_URL = "omfp://protocol/methods";

/** Name of the tool that calls a protocol method. */
export const CALL_TOOL = "omfp_call";

/** `thread.*` methods that only read: a missing `threadId` means the calling thread (AGT-041). */
export const READS_OWN_THREAD: readonly string[] = [
  "thread.session",
  "thread.state",
  "thread.mcp_servers",
  "thread.commands",
  "thread.models",
  "thread.thinking_levels",
  "thread.tree",
];

/**
 * Those of {@link READS_OWN_THREAD} the thread's host answers, started for it when it does not run, its MCP servers
 * with it: approvals ask before one that names another thread than the caller's own (DMN-1720).
 */
export const STARTS_READ_THREAD: readonly string[] = [
  "thread.state",
  "thread.models",
  "thread.thinking_levels",
  "thread.tree",
];

/** Methods that only read one workspace: a missing `workspaceId` means the calling thread's workspace (AGT-041). */
export const READS_OWN_WORKSPACE: readonly string[] = [
  "workspaces.read_file",
  "workspaces.find_file",
  "workspaces.mcp_servers",
  "jobs.list",
  "jobs.runs",
  "views.errors",
  "windows.check_widget",
];

/**
 * Methods of one workspace that do more than read it: they change its views or windows, or start a process or load
 * code to answer (an MCP server, the init files). A missing `workspaceId` means the caller's too (AGT-409), and
 * approvals ask before them like before any other call (DMN-1720).
 */
export const ACTS_ON_OWN_WORKSPACE: readonly string[] = [
  "workspaces.check",
  "mcp.test",
  "mcp.tools",
  "views.mount",
  "views.mount_update",
  "views.unmount",
  "views.reset",
  "windows.run",
];

/**
 * Methods beyond those reading the calling thread or its workspace that change nothing but what the user is told or
 * shown about the thread: approvals never ask before them (DMN-953).
 */
export const UNASKED_METHODS: readonly string[] = [
  "agents.set_title",
  "agents.notify",
  "agents.open_file",
  "windows.list",
  "windows.state",
  "jobs.output",
];

/** Why agents cannot call `method`; `undefined` when they can. */
export function notForAgents(method: string): string | undefined {
  if (!CONNECTION_ONLY.includes(method)) return undefined;
  return `\`${method}\` needs a window's connection, so agents cannot call it; ${METHODS_URL} lists the methods ${CALL_TOOL} accepts`;
}

/** `omfp://protocol/methods` (Markdown): the protocol's methods, in table order, that `defined` says this daemon has. */
export function listMethods(defined: (method: string) => boolean): string {
  const lines = METHODS.filter((method) => defined(method) && notForAgents(method) === undefined).map((method) =>
    `- \`${method}\` — ${METHOD_DESCRIPTIONS[method] ?? ""}`.trimEnd(),
  );
  return [
    "# omfp protocol methods",
    "",
    `Call one with ${CALL_TOOL} { method, params }; read ${METHODS_URL}/<name> for its params and result types. From a`,
    "thread, a read-only `thread.*` method without `threadId` reads the calling thread, and a method of one workspace",
    `(${[...READS_OWN_WORKSPACE, ...ACTS_ON_OWN_WORKSPACE].map((method) => `\`${method}\``).join(", ")}) without`,
    "`workspaceId` acts on the calling thread's workspace.",
    "",
    ...lines,
    "",
  ].join("\n");
}

/** `omfp://protocol/methods/<name>` (Markdown), or why there is no such method. */
export function describeMethod(name: string, defined: (method: string) => boolean): string {
  const refused = notForAgents(name);
  if (refused !== undefined) throw new RpcFailure("bad_request", refused);
  if (!(METHODS as readonly string[]).includes(name) || !defined(name)) {
    throw new RpcFailure(
      "not_found",
      `unknown omfp protocol method \`${name}\`; ${METHODS_URL} lists the methods ${CALL_TOOL} accepts`,
    );
  }
  const declarations = protocolDeclarations();
  const signature = methodSignature(name);
  const shown = new Set<string>();
  const sections: string[] = [`# \`${name}\``, "", METHOD_DESCRIPTIONS[name] ?? "", ""];
  for (const [part, type] of [
    ["Params", signature?.params],
    ["Result", signature?.result],
  ] as const) {
    if (type === undefined || !declarations.has(type)) {
      sections.push(`## ${part}: \`${type ?? "unknown"}\``, "", "Any JSON value.", "");
      continue;
    }
    sections.push(`## ${part}: \`${type}\``, "", "```ts", declarations.get(type) ?? "", "```", "");
    shown.add(type);
  }
  const used = closure([...shown], declarations).filter((type) => !shown.has(type));
  if (used.length > 0) {
    sections.push("## Types they use", "", "```ts", used.map((type) => declarations.get(type)).join("\n\n"), "```", "");
  }
  return sections.join("\n");
}

let generated: string | undefined;

/** The source of `@omfp/protocol`'s generated types. */
function generatedSource(): string {
  generated ??= readFileSync(fileURLToPath(new URL("./generated.ts", import.meta.resolve("@omfp/protocol"))), "utf8");
  return generated;
}

let parsed: Map<string, string> | undefined;

/** Every `export type` / `export interface` of the generated types with its doc comment, by name. */
function protocolDeclarations(): Map<string, string> {
  if (parsed !== undefined) return parsed;
  parsed = new Map();
  // Declarations are separated by blank lines; a block's doc comment precedes its `export`.
  for (const block of generatedSource().split(/\n\s*\n/)) {
    const match = /^export (?:type|interface) (\w+)/m.exec(block);
    if (match?.[1] !== undefined && match[1] !== "Methods") parsed.set(match[1], block.trim());
  }
  return parsed;
}

/** The params and result type names of `method` in the `Methods` table. */
function methodSignature(method: string): { params: string; result: string } | undefined {
  const line = new RegExp(`^\\s*"${method.replaceAll(".", "\\.")}": \\{ params: (\\w+); result: (\\w+) \\};`, "m").exec(
    generatedSource(),
  );
  return line?.[1] === undefined || line[2] === undefined ? undefined : { params: line[1], result: line[2] };
}

/** `roots` and every declared type their declarations name, transitively, in discovery order. */
function closure(roots: string[], declarations: Map<string, string>): string[] {
  const seen = new Set(roots);
  const queue = [...roots];
  for (let type = queue.shift(); type !== undefined; type = queue.shift()) {
    // Comments name types too (e.g. `views.json`), so only the code is scanned.
    const code = (declarations.get(type) ?? "").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [word] of code.matchAll(/\b[A-Z]\w*\b/g)) {
      if (!seen.has(word) && declarations.has(word)) {
        seen.add(word);
        queue.push(word);
      }
    }
  }
  return [...seen];
}
