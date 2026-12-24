/** DMN-952, DMN-955. The workspace decides first. Only the kernel can add the mode and a read-only exception. */
import { decode } from "@omfp/core";
import type { ApprovalMode } from "@omfp/protocol";

const { exact, struct, oneOf, str, optional } = decode;
export const approvalModeValue = oneOf(["yolo", "write", "always-ask", "always-ask-cached"] satisfies ApprovalMode[]);
const answer = oneOf(["allow", "deny"]);
const question = exact(struct({ ask: str }));

/** A hook can ask one question. It cannot grant other exceptions. */
export const ToolDecision = (value: unknown) => (typeof value === "string" ? answer(value) : question(value));
export type ToolDecision = decode.Of<typeof ToolDecision>;

/** Thread host → kernel: `{ threadId, tool, args }` → `ApprovalDecision`. */
export const DECIDE_METHOD = "approvals.decide";
export const ApprovalDecision = exact(
  struct({
    mode: approvalModeValue,
    decision: ToolDecision,
    /** Session grants expire on any change, including changing away and back between calls. */
    revision: optional(decode.int),
    reason: optional(str),
    readOnly: optional((value: unknown) => (value === true ? (true as const) : decode.fail())),
  }),
);
export type ApprovalDecision = decode.Of<typeof ApprovalDecision>;
