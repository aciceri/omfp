/**
 * Antigravity uses the permission method both for tools and for multiple-choice questions (DMN-1797).
 * Return only opaque, one-use option IDs. Never choose by label, position or a remembered decision.
 */
import { decode, isObject } from "@omfp/core";
import { tools } from "./tools.ts";

/** Project only registered OMFP names. Neither the title nor arbitrary MCP arguments may enter history. */
export function omfpTool(call: Readonly<Record<string, unknown>>) {
  const { kind, name, rawInput } = call;
  if (kind !== "execute" || name !== "call_mcp_tool" || !isObject(rawInput) || rawInput.ServerName !== "omfp") return;
  return tools.find((t) => t.name === rawInput.ToolName)?.name;
}

const identifier = decode.where(decode.str, (s) => s.length <= 256 && s.trim().length > 0);
const options = decode.bounded(
  decode.struct({
    optionId: identifier,
    kind: decode.oneOf(["allow_once", "allow_always", "reject_once", "reject_always"]),
  }),
  32,
  1,
);
const action = decode.oneOf(["execute", "read", "edit", "delete", "move", "fetch", "search"]);
function description(kind: decode.Of<typeof action>, raw: unknown) {
  if (!isObject(raw)) return;
  const field =
    kind === "execute"
      ? (raw.CommandLine ?? raw.command_line)
      : kind === "edit"
        ? raw.TargetFile
        : kind === "read"
          ? raw.AbsolutePath
          : undefined;
  if (typeof field !== "string" || field.length > 8192 || !field.trim()) return;
  if (kind === "read") return `Read ${field}`;
  if (kind === "edit") return `Edit ${field}`;
  const dir = raw.Cwd ?? raw.cwd;
  if (dir === undefined) return `Run ${field}`;
  if (typeof dir === "string" && dir.length <= 1024) return `Run in ${dir}\n${field}`;
  return;
}

export function permission({ toolCall, options: raw }: Readonly<Record<string, unknown>>, connected = false) {
  if (!isObject(toolCall)) return;
  const key = decode.decodeOrUndefined(identifier, toolCall.toolCallId);
  const kind = decode.decodeOrUndefined(action, toolCall.kind);
  if (!key || !kind || key.startsWith("interaction_")) return;
  const choices = decode.decodeOrUndefined(options, raw);
  if (!choices || new Set(choices.map((c) => c.optionId)).size !== choices.length) return;
  const allow = choices.filter((c) => c.kind === "allow_once");
  const deny = choices.filter((c) => c.kind === "reject_once");
  const yes = allow[0]?.optionId;
  if (!yes || allow.length !== 1 || deny.length > 1) return;
  const tool = connected ? omfpTool(toolCall) : undefined;
  const message = tool ? `Call ${tool} on this workspace's OMFP server` : description(kind, toolCall.rawInput);
  return Object.freeze({ yes, no: deny[0]?.optionId, message });
}
