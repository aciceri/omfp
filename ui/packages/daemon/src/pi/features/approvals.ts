/**
 * Approvals, thread host side (decision 7, DMN-952..DMN-955): before every tool call (pi's `tool_call` event) the host
 * asks the kernel (`approvals.decide`) for the thread's approval mode and the workspace's `tool/before` decision, then:
 *
 * - the workspace's `deny` blocks the call, its `{ ask }` asks the user that question (a confirm card);
 * - otherwise the mode decides: `yolo` runs everything, `write` asks before exec tools (`bash`, `powershell`,
 *   `omfp_eval`), `always-ask` before exec and write tools (`edit`, `write`); `always-ask-cached` asks the same, but
 *   the user may allow a tool for the rest of the session. Read and other tools always run.
 *
 * Questions go through pi's `ctx.ui` dialogs, which the `tools` feature shows as interaction cards in the windows; a
 * denied or unanswered question blocks the call with the reason the agent reads.
 */

import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { type ApprovalDecision, DECIDE_METHOD } from "../../features/approvals.ts";
import type { ThreadFeature, ThreadHostContext } from "../feature.ts";

const WRITE_TOOLS: Record<string, true> = { edit: true, write: true };
const EXEC_TOOLS: Record<string, true> = { bash: true, powershell: true, omfp_eval: true };

const ALLOW = "Allow";
const DENY = "Deny";

/** What the call does, in one line the user reads. */
function describe(event: ToolCallEvent): string {
  const input = event.input;
  const detail =
    "command" in input && typeof input.command === "string"
      ? input.command
      : "path" in input && typeof input.path === "string"
        ? input.path
        : "";
  return detail === "" ? event.toolName : `${event.toolName}: ${detail}`;
}

/** Whether `mode` asks before `tool`. */
function modeAsks(mode: ApprovalDecision["mode"], tool: string): boolean {
  if (mode === "yolo") return false;
  if (Object.hasOwn(EXEC_TOOLS, tool)) return true;
  return mode !== "write" && Object.hasOwn(WRITE_TOOLS, tool);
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
    pi.on("tool_call", async (event, ctx: ExtensionContext) => {
      const { mode, decision, reason } = (await host.callKernel(DECIDE_METHOD, {
        threadId: host.init.threadId,
        tool: event.toolName,
        args: event.input,
      })) as ApprovalDecision;
      if (mode !== allowedIn) {
        allowed.clear();
        allowedIn = mode;
      }
      if (decision === "deny") return { block: true, reason: `Denied: ${reason ?? "refused"}.` };
      const what = describe(event);
      const dialog = ctx.signal === undefined ? {} : { signal: ctx.signal };
      if (typeof decision === "object") {
        const confirmed = await ctx.ui.confirm("Allow this tool call?", `${decision.ask}\n\n${what}`, dialog);
        return confirmed ? undefined : { block: true, reason: "Denied: the user did not allow this tool call." };
      }
      if (!modeAsks(mode, event.toolName)) return undefined;
      if (mode === "always-ask-cached" && allowed.has(event.toolName)) return undefined;
      if (mode === "always-ask-cached") {
        const always = `Allow ${event.toolName} for this session`;
        const choice = await ctx.ui.select(`Allow ${what}?`, [ALLOW, always, DENY], dialog);
        if (choice === always) allowed.add(event.toolName);
        if (choice === ALLOW || choice === always) return undefined;
      } else if (await ctx.ui.confirm("Allow this tool call?", what, dialog)) {
        return undefined;
      }
      return { block: true, reason: "Denied: the user did not allow this tool call." };
    });
  },
};
