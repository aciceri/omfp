/** Both native and Pi agents in managed turns get these nonblocking tools (AGT-536). */
import { decode } from "@omfp/core";
import { SwarmDelegation } from "@omfp/protocol";
import { Type } from "typebox";
import type { WorkerLease } from "../peer/enrollment.ts";
import { RpcFailure } from "../rpc.ts";

const id = Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$" });
const exact = { additionalProperties: false };
const task = Type.Object(
  {
    id,
    goal: Type.String({ minLength: 1, maxLength: 8192 }),
    on: Type.Optional(id),
    role: Type.Optional(Type.Union([Type.Literal("writer"), Type.Literal("reviewer")])),
    after: Type.Optional(Type.Array(id, { maxItems: 16, uniqueItems: true })),
  },
  exact,
);
const end = "When ready, end your turn to free capacity. Child results start one follow-up on this thread.";
export const taskTools = [
  {
    name: "task",
    description: `Schedule children. Give each a unique ID. Optionally pin on a selected pool name or wait after earlier sibling IDs. In a checked Git run each writer needs a reviewer child. ${end}`,
    parameters: Type.Object({ tasks: Type.Array(task, { minItems: 1, maxItems: 16 }) }, exact),
  },
  {
    name: "task_wait",
    description: `List pending children immediately. Do not poll. ${end}`,
    parameters: Type.Object({}, exact),
  },
] as const;
export const taskMethod = "swarm.task";
export interface Permit {
  readonly signal: AbortSignal;
  readonly directory?: string;
  readonly worker?: WorkerLease;
  readonly pool: readonly string[];
  current(): boolean;
  requireInput?(): void;
  delegate(input: SwarmDelegation): readonly string[];
  pending(): readonly string[];
}
const empty = decode.exact(decode.struct({}));
export function callTask(permit: Permit | undefined, name: string, args: unknown) {
  if (!permit?.current())
    throw new RpcFailure("unauthorized", "This turn cannot delegate. No tasks were added. Check the original run.");
  if (name === "task") {
    const input = decode.decodeOrUndefined(SwarmDelegation, args);
    if (input) return JSON.stringify({ queued: permit.delegate(input), next: end });
  }
  if (name === "task_wait" && decode.decodeOrUndefined(empty, args))
    return JSON.stringify({ pending: permit.pending(), next: end });
  throw new RpcFailure(
    "bad_request",
    "The swarm needs valid task arguments. No tasks were added. Read the current tool descriptions.",
  );
}
