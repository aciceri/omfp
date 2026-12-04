/**
 * The rows of `omfp:mcp` (UI-290..UI-292, UI-1150, UI-1151): the MCP servers of a workspace or a thread
 * (`workspaces.mcp_servers`, `thread.mcp_servers`, PRT-430..PRT-433) as text, marks and actions, with what `mcp.test`
 * found (PRT-500) over them.
 */

import type { McpServer, McpServers, RestartReason } from "@omfp/protocol";
import { strings } from "../strings/index.ts";

const text = strings.shell.mcp;

/**
 * The mark of a row: `done` (●) connected, `failed` (●) failed, `running` (the spinner) connecting or being checked or
 * tested, `idle` else.
 */
export type McpMark = "done" | "failed" | "running" | "idle";

export interface McpRow {
  readonly name: string;
  readonly mark: McpMark;
  /** `connected`, `failed`, `connecting…`, `checking…`, `testing…`, … */
  readonly stateLabel: string;
  /** `N tools` once connected. */
  readonly tools: string | undefined;
  /** The names of its tools, as `mcp.test` found them. */
  readonly toolNames: string | undefined;
  /** Its state is what `mcp.test` found, not the thread's. */
  readonly tested: boolean;
  /** Enabled: `mcp.test` can start it. */
  readonly testable: boolean;
  /** `stdio`, `http` or `sse`, then the command or URL. */
  readonly transport: string;
  readonly target: string;
  /** omp's error when the check failed. */
  readonly error: string | undefined;
  /** Where it is defined, as shown: the workspace-relative path when the file is in the workspace, else absolute. */
  readonly source: string;
  /** The tool whose config it is (`omp`, `cursor`, …). */
  readonly origin: string;
  /** The workspace path the file tab opens; `undefined` for a file outside the workspace. */
  readonly openPath: string | undefined;
  /** Why the row has no live state although a thread runs (omp checks only its own files). */
  readonly note: string | undefined;
  readonly disabled: boolean;
  /** An enabled `http` or `sse` server: pi can sign in to it again with OAuth (`/mcp login <name>`, UI-348). */
  readonly reauthorizable: boolean;
}

/**
 * What is in flight: nothing, a check of every server, a reconnect or a test (`mcp.test`) of one server (`name`) or
 * all (`undefined`).
 */
export type McpPending =
  | { readonly kind: "none" }
  | { readonly kind: "check" }
  | { readonly kind: "reconnect"; readonly name: string | undefined }
  | { readonly kind: "test"; readonly name: string | undefined };

/** Per server name, what `mcp.test` found last. */
export type McpTests = Readonly<Record<string, McpServer>>;

/**
 * `tests` with the servers `mcp.test` answered `tested`. The map has no prototype, so a server named `constructor` or
 * `__proto__` is an entry like any other.
 */
export function withTests(tests: McpTests, tested: McpServers): McpTests {
  const next: Record<string, McpServer> = Object.assign(Object.create(null), tests);
  for (const server of tested.servers) if (server.tested === true) next[server.name] = server;
  return next;
}

/** What `mcp.test` found for `name`: own entries only, never what `Object.prototype` holds. */
function testOf(tests: McpTests, name: string): McpServer | undefined {
  return Object.hasOwn(tests, name) ? tests[name] : undefined;
}

export const MCP_IDLE: McpPending = { kind: "none" };

/** A restart the daemon holds back while background work runs (UI-349): its button's label and hint. */
export interface PendingRestart {
  readonly label: string;
  readonly hint: string;
  /** It loads new MCP tools: `omfp:mcp` offers it too. */
  readonly mcp: boolean;
}

/** The restart a thread summary's `restartPending` holds (PRT-134), named by its reasons; `undefined` when none. */
export function pendingRestart(reasons: readonly RestartReason[] | undefined): PendingRestart | undefined {
  if (reasons === undefined || reasons.length === 0) {
    return undefined;
  }
  const login = reasons.includes("login");
  const mcp = reasons.some((reason) => reason !== "login");
  const text = strings.shell.mcp.restartPending;
  return { ...(login ? (mcp ? text.both : text.login) : text.mcp), mcp };
}

/** The prompt that makes the thread's pi sign in to `name` again (UI-348): pi's own `/mcp login <name>` command
 * (its `mcp` extension), answered by `command_output` notices. */
export function reauthPrompt(name: string): string {
  return `/mcp login ${name}`;
}

/** Whether `server` is being checked by `pending`. */
function inFlight(server: McpServer, pending: McpPending, running: boolean): boolean {
  if (server.state === "disabled" || !server.checkable) {
    return false;
  }
  switch (pending.kind) {
    case "none":
      return false;
    case "check":
      return running;
    case "reconnect":
    case "test":
      return pending.name === undefined || pending.name === server.name;
  }
}

function mark(server: McpServer): McpMark {
  switch (server.state) {
    case "connected":
      return "done";
    case "failed":
      return "failed";
    case "connecting":
      return "running";
    default:
      return "idle";
  }
}

/**
 * One row per server of `listing`, in pi's precedence order, what `tests` found replacing a server's state;
 * `pending` turns the servers it checks or tests into spinners.
 */
export function mcpRows(listing: McpServers, pending: McpPending = MCP_IDLE, tests: McpTests = {}): McpRow[] {
  const threadRuns = listing.threadId !== undefined && listing.threadId !== null && listing.running;
  return listing.servers.map((listed) => {
    const found = listed.state === "disabled" ? undefined : testOf(tests, listed.name);
    const server = found ?? listed;
    const checking = inFlight(listed, pending, listing.running);
    const tools = server.tools ?? undefined;
    const names = server.toolNames ?? [];
    return {
      name: server.name,
      mark: checking ? "running" : mark(server),
      stateLabel: checking
        ? pending.kind === "test"
          ? text.state.testing
          : text.state.checking
        : found === undefined
          ? text.state[server.state]
          : text.tested(text.state[server.state]),
      tools: !checking && tools !== undefined ? text.tools(tools) : undefined,
      toolNames: !checking && names.length > 0 ? names.join(", ") : undefined,
      tested: found !== undefined,
      testable: listed.state !== "disabled",
      transport: server.transport,
      target: server.target,
      error: checking ? undefined : (server.error ?? undefined),
      source: server.source.workspacePath ?? server.source.path,
      origin: server.source.tool,
      openPath: server.source.workspacePath ?? undefined,
      note: threadRuns && !listed.checkable && listed.state !== "disabled" ? text.notCheckable : undefined,
      disabled: server.state === "disabled",
      reauthorizable: server.state !== "disabled" && (server.transport === "http" || server.transport === "sse"),
    };
  });
}

/** The line over the boxes: whose servers these are and whether they were checked. */
export function mcpStatus(listing: McpServers): string {
  if (listing.threadId === undefined || listing.threadId === null) {
    return text.workspaceOnly;
  }
  return listing.running ? text.checked : text.notRunning;
}
