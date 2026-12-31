/** AGT-545. Stored child rows link a role and its folder to a thread, and a result to the original card.
 * The initial schema predates root IDs, effort and budgets. Migrations leave those columns null. */
import { decode } from "@omfp/core";
import { ChildAgent, ChildName, SUBAGENT_EFFORT_LEVELS } from "../../agent/subagents.ts";
import { validThreadId } from "../../kernel/ids.ts";
import { RpcFailure } from "../../rpc.ts";

const { exact, struct, str, bool, int, num, oneOf, optional, where, fail } = decode;
const status = oneOf(["completed", "failed", "aborted"]);
const thread = where(str, validThreadId);
const nullable =
  <T>(read: decode.Decoder<T>) =>
  (value: unknown) =>
    value === null ? null : read(value);
const flag = (value: unknown) => (value === 1 ? true : value === 0 ? false : fail());
const storedLimit = 16 * 1024 * 1024;
const stored =
  <T>(read: decode.Decoder<T>) =>
  (raw: unknown) => {
    const value = str(raw);
    if (value.length > storedLimit) fail();
    return read(JSON.parse(value));
  };

export const ChildResult = where(
  exact(
    struct({
      id: ChildName,
      threadId: thread,
      parentToolCallId: ChildName,
      key: ChildName,
      agent: ChildName,
      status,
      exitCode: int,
      aborted: bool,
      output: str,
      durationMs: num,
      usage: exact(struct({ totalTokens: num, cost: exact(struct({ total: num })) })),
      error: optional(str),
      lastIntent: optional(str),
    }),
  ),
  (r) => r.id === r.key && r.aborted === (r.status === "aborted") && r.exitCode === (r.status === "completed" ? 0 : 1),
);
export type ChildResult = decode.Of<typeof ChildResult>;

/** Return exactly what the parent will see after a restart. Never clip a role or card identity. */
export function saveReport(input: ChildResult) {
  const full = ChildResult(input);
  if (full.output.length + (full.error?.length ?? 0) + (full.lastIntent?.length ?? 0) <= storedLimit) {
    const serialized = JSON.stringify(full);
    if (serialized.length <= storedLimit) return Object.freeze({ record: full, serialized });
  }
  // Three text fields of at most 768 Ki code units fit even with sixfold escaping.
  const keep = 768 * 1024;
  const clip = (s: string) =>
    s.length <= keep ? s : `${s.slice(0, keep)}\n[Remaining text omitted from the report. Inspect the child thread.]`;
  const record = ChildResult({
    ...full,
    output: clip(full.output),
    ...(full.error && { error: clip(full.error) }),
    ...(full.lastIntent && { lastIntent: clip(full.lastIntent) }),
  });
  return Object.freeze({ record, serialized: JSON.stringify(record) });
}

const child = where(
  exact(
    struct({
      threadId: thread,
      parentId: thread,
      rootId: nullable(thread),
      toolCallId: ChildName,
      key: ChildName,
      task: str,
      startedAt: int,
      agent: stored(ChildAgent),
      budget: nullable(where(int, (n) => n >= 1)),
      effort: nullable(oneOf(SUBAGENT_EFFORT_LEVELS)),
      delivered: flag,
      userMessaged: flag,
      status: nullable(status),
      result: nullable(stored(ChildResult)),
    }),
  ),
  (r) =>
    r.threadId !== r.parentId &&
    (r.result === null
      ? r.status === null && !r.delivered
      : r.result.threadId === r.threadId &&
        r.result.parentToolCallId === r.toolCallId &&
        r.result.status === r.status &&
        r.result.key === r.key &&
        r.result.agent === r.agent.name),
);

export function readChild(raw: unknown) {
  try {
    return child(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof decode.Invalid)) throw error;
    throw new RpcFailure(
      "internal",
      "A saved child has an unreadable role, folder identity or result. No agent can safely resume it. Restore a compatible database before retrying.",
      { format: error instanceof SyntaxError ? "json" : "row" },
    );
  }
}
