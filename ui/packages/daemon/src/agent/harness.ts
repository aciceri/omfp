/**
 * One supervised process per thread. The kernel supplies identity and storage, the adapter chooses its entry point,
 * startup data, cold capabilities and how to recover a transcript without starting a worker (DMN-1727).
 */
import type { ThreadEvent } from "@omfp/core";
import type { AgentScope, ThreadInit } from "../contracts.ts";
import type { HostStandby } from "../host-standby.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";
import type { ToolAccess } from "../native/access.ts";
import type { NativeInit } from "../native/launch.ts";
import type { offer } from "./offer.ts";

export interface Harness {
  readonly entry: URL | string;
  readonly standby?: HostStandby;
  readonly tools?: Pick<ToolAccess, "attach" | "observe" | "answer">;
  readonly initial: ReturnType<typeof offer>;
  create?(dir: string): void;
  history(dir: string): Promise<Extract<ThreadEvent, { kind: "history" }> | undefined>;
  /** Check installation before spawning. Rebuild the input at each restart. */
  prepare(): (scope: AgentScope, thread: ThreadRuntime) => ThreadInit | NativeInit;
}
