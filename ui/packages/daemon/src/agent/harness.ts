/**
 * One supervised process per thread. The kernel supplies identity and storage, the adapter chooses its entry point,
 * startup data, cold capabilities and how to recover a transcript without starting a worker (DMN-1727).
 */
import type { ThreadEvent } from "@omfp/core";
import type { AgentScope } from "../contracts.ts";
import type { HostStandby } from "../host-standby.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";
import type { Endpoint } from "../rpc.ts";
import type { Binding } from "./binding.ts";
import type { InteractionAnswer } from "./conversation.ts";
import type { offer } from "./offer.ts";

/** A thread's initial scope is common. Only the producer and its worker see the adapter's additional fields. */
export interface Harness<Init extends AgentScope = AgentScope> {
  readonly entry: URL | string;
  /** A restored chat may gain an owner-approved local tool bridge while keeping its original receipt. */
  readonly identity?: Binding["identity"];
  readonly standby?: HostStandby;
  readonly tools?: {
    attach(endpoint: Endpoint, thread: ThreadRuntime): void;
    observe?(event: ThreadEvent): void;
    answer?(answer: InteractionAnswer): boolean;
  };
  readonly initial: ReturnType<typeof offer>;
  create?(dir: string): void;
  history(dir: string): Promise<Extract<ThreadEvent, { kind: "history" }> | undefined>;
  /** A harness with a local journal can restore it by session ID without cloning it over the port (DMN-2116). */
  resumeHistory?(dir: string, sessionId: string): Extract<ThreadEvent, { kind: "history" }>;
  /** Check installation before spawning. Rebuild the input at each restart. */
  prepare(): (scope: AgentScope, thread: ThreadRuntime) => Init;
}

/** All cold reads and admissions use this daemon's installation, including after a worker crash (ARC-014). */
export interface Harnesses {
  readonly agentDir: string | undefined;
  readonly standby: HostStandby | undefined;
  select(row: { readonly id: string; readonly harness?: Binding }, localChatProject: string | undefined): Harness;
}

/** The tools of a thread limited to `limit` too (a parent's list for its child): those of `tools` also in `limit`. */
export function narrowTools(
  tools: readonly string[] | null,
  limit: readonly string[] | null,
): readonly string[] | null {
  if (limit === null) return tools === null ? null : Object.freeze([...tools]);
  if (tools === null) return Object.freeze([...limit]);
  const allowed = new Set(limit);
  return Object.freeze(tools.filter((name) => allowed.has(name)));
}
