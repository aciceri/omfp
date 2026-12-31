/**
 * Approvals, thread host side (decision 7, DMN-952..DMN-956): before every tool call (pi's `tool_call` event) the host
 * asks the kernel (`approvals.decide`) for the thread's approval mode and the workspace's `tool/before` decision, then:
 *
 * - the workspace's `deny` blocks the call, its `{ ask }` asks the user that question (a confirm card);
 * - otherwise the mode decides. Only the tools known to change nothing ({@link READ_ONLY_TOOLS}, the workspace's
 *   declared tools marked `readOnly` or whose `readOnly` function says so of this call, and `omfp_call` of a method
 *   that only reads, or only tells or shows the user something about the thread) run without asking; every other
 *   tool (the shell, jobs, evals, window code, `omfp_call` of any other method, MCP tools, extension tools, tools
 *   added later) may write or execute, so: `yolo` runs everything; `write` runs file edits (`edit`, `write`) and asks
 *   before the rest;
 *   `always-ask` asks before edits too; `always-ask-cached` asks like `always-ask` but the user may allow a tool (an
 *   `omfp_call` method) for the rest of the session.
 *
 * Questions go through pi's `ctx.ui` dialogs, which the `tools` feature shows as interaction cards in the windows; a
 * denied or unanswered question blocks the call with the reason the agent reads.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { decode, isObject } from "@omfp/core";
import { ApprovalDecision, DECIDE_METHOD } from "../../agent/approval.ts";
import { CALL_TOOL, READS_OWN_THREAD, READS_OWN_WORKSPACE, UNASKED_METHODS } from "../../features/agents/catalog.ts";
import type { ThreadFeature, ThreadHostContext } from "../feature.ts";
import { readOnlyTool } from "./declared-tools.ts";

/**
 * Tools that only read or wait, or only talk to the user, run in every mode: pi's file reads, the waits of jobs and
 * subagents, `job_progress`, `task` (a subagent's thread asks under its own approvals: its parent's mode, AGT-422), and the question
 * and card tools (the user answers them).
 */
const READ_ONLY_TOOLS: Record<string, true> = {
  palette_list: true,
  overlay_inspect: true,
  overlay_preview: true,
  read: true,
  grep: true,
  find: true,
  ls: true,
  job_wait: true,
  job_progress: true,
  task: true,
  task_wait: true,
  omfp_thread_wait: true,
  ask: true,
  omfp_card: true,
};

/** File edits: run without asking in `write`. */
const FILE_TOOLS: Record<string, true> = { edit: true, write: true };

const ALLOW = "Allow";
const DENY = "Deny";

/** The most of an `omfp_call`'s params a question shows. */
const ASKED_PARAMS = 2_000;

/**
 * What the call does, as the user reads it (DMN-1719): the command, the path, or the code (a `codemode` script, an
 * `omfp_eval`, a card's), after the tool's name; a protocol call's method with its params.
 */
export function asked(tool: string, input: Record<string, unknown>): string {
  if (tool === "overlay_edit")
    return `Save a revision of this workspace’s commands and panels? ${JSON.stringify(input.change ?? {})}`;
  if (tool === "palette_edit")
    return `Change this workspace’s command palette and shortcuts? ${JSON.stringify(input.change ?? {})}`;
  const detail =
    "command" in input && typeof input.command === "string"
      ? input.command
      : "path" in input && typeof input.path === "string"
        ? input.path
        : "code" in input && typeof input.code === "string"
          ? input.code
          : "";
  if (tool === CALL_TOOL && "method" in input && typeof input.method === "string") {
    const params = JSON.stringify(input.params ?? {});
    const shown =
      params.length > ASKED_PARAMS
        ? `${params.slice(0, ASKED_PARAMS)}… (${params.length} characters of params)`
        : params;
    return `${tool}: ${input.method} ${shown}`;
  }
  return detail === "" ? tool : `${tool}: ${detail}`;
}

/** The method of an `omfp_call`; `undefined` for other tools. */
function calledMethod(tool: string, input: unknown): string | undefined {
  if (tool !== CALL_TOOL || typeof input !== "object" || input === null || !("method" in input)) return undefined;
  return typeof input.method === "string" ? input.method.trim() : undefined;
}

/** Whether `mode` asks before calling `tool` with `input`. */
export function modeAsks(mode: ApprovalDecision["mode"], tool: string, input: unknown): boolean {
  if (mode === "yolo") return false;
  // A card that brings its own code runs it in the user's window: that is no reading (DMN-1718).
  if (Object.hasOwn(READ_ONLY_TOOLS, tool)) return tool === "omfp_card" && isObject(input) && input.code !== undefined;
  const method = calledMethod(tool, input);
  if (
    method !== undefined &&
    (READS_OWN_THREAD.includes(method) || READS_OWN_WORKSPACE.includes(method) || UNASKED_METHODS.includes(method))
  ) {
    return false;
  }
  return !(mode === "write" && Object.hasOwn(FILE_TOOLS, tool));
}

export const approvals: ThreadFeature = {
  name: "approvals",
  extension(pi, host: ThreadHostContext) {
    /**
     * Tools the user allowed for the rest of the session in `always-ask-cached`; forgotten once the thread's mode
     * changes, so another mode never inherits them.
     */
    const allowed = new Set<string>();
    let allowedIn: ApprovalDecision["mode"] | undefined;
    let allowedAt: number | undefined;
    pi.on("tool_call", (event, ctx: ExtensionContext) =>
      // An `approval` span under the call's (DMN-1267): the mode, whether the user was asked, the decision.
      host.telemetry.approval(
        event.toolCallId,
        event.toolName,
        async (record) => {
          const raw = await host
            .callKernel(DECIDE_METHOD, {
              threadId: host.init.threadId,
              tool: event.toolName,
              args: event.input,
            })
            .catch(() => undefined);
          const answer = decode.decodeOrUndefined(ApprovalDecision, raw);
          if (!answer)
            return { block: true, reason: "Denied: no valid approval was received. Check the daemon and try again." };
          const { mode, decision, reason, readOnly, revision } = answer;
          record(mode, false);
          if (mode !== allowedIn || revision !== allowedAt) {
            allowed.clear();
            allowedIn = mode;
            allowedAt = revision;
          }
          if (decision === "deny") return { block: true, reason: `Denied: ${reason ?? "refused"}.` };
          const what = asked(event.toolName, event.input);
          const dialog = ctx.signal === undefined ? {} : { signal: ctx.signal };
          if (typeof decision === "object") {
            record(mode, true);
            const confirmed = await ctx.ui.confirm("Allow this tool call?", `${decision.ask}\n\n${what}`, dialog);
            return confirmed ? undefined : { block: true, reason: "Denied: the user did not allow this tool call." };
          }
          if (readOnly || !modeAsks(mode, event.toolName, event.input) || readOnlyTool(host, event.toolName)) {
            return undefined;
          }
          // An `omfp_call` is allowed per method: allowing `threads.list` must not allow `terminals.start`.
          const method = calledMethod(event.toolName, event.input);
          const key = method === undefined ? `tool/${event.toolName}` : `method/${method}`;
          if (mode === "always-ask-cached" && allowed.has(key)) return undefined;
          record(mode, true);
          if (mode === "always-ask-cached") {
            const always = `Allow ${method === undefined ? event.toolName : `${event.toolName} ${method}`} for this session`;
            const choice = await ctx.ui.select(`Allow ${what}?`, [ALLOW, always, DENY], dialog);
            if (choice === always && allowedIn === mode && allowedAt === revision) allowed.add(key);
            if (choice === ALLOW || choice === always) return undefined;
          } else if (await ctx.ui.confirm("Allow this tool call?", what, dialog)) {
            return undefined;
          }
          return { block: true, reason: "Denied: the user did not allow this tool call." };
        },
        (result) => result?.block !== true,
      ),
    );
  },
};
