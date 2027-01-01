/**
 * Thread features (#396): how a feature adds behavior to a thread host without editing the host itself. A feature
 * registers tools and hooks in the session's inline `omfp` extension (`extension`), and kernel→host handlers once the
 * session exists (`attach`). Features are listed in `features/index.ts` and installed in that order by every thread host.
 */

import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ThreadEvent } from "@omfp/core";
import type { ThreadInit } from "../contracts.ts";
import type { Endpoint } from "../rpc.ts";
import type { AgentTelemetry } from "../telemetry/agent.ts";

/** What a thread feature sees of its host. */
export interface ThreadHostContext {
  readonly init: ThreadInit;
  /** The port to the kernel: `handle` kernel calls, `notify` notices. */
  readonly endpoint: Endpoint;
  /** Appends one event to the thread's topic (in order with pi's own events). */
  emit(event: ThreadEvent): void;
  /** Calls a protocol method as this thread's agent (`kernel.call`). */
  callKernel(method: string, params: unknown): Promise<unknown>;
  /** The thread's pi session; throws before it exists (inside `extension`, use `ctx` of pi's callbacks instead). */
  session(): AgentSession;
  /** Whether the host is currently stopping a turn (`thread.abort`), so features do not start a new one. */
  isStopping?(): boolean;
  /** The agent's spans: tools run in their call's span, approvals are spans of their own. */
  readonly telemetry: AgentTelemetry;
}

/** One feature of every thread host. */
export interface ThreadFeature {
  readonly name: string;
  /** Registers tools, commands and event hooks in the session's inline extension, before the session starts. */
  extension?(pi: ExtensionAPI, host: ThreadHostContext): void;
  /** Registers kernel→host handlers and subscriptions once the session exists. */
  attach?(host: ThreadHostContext): void | Promise<void>;
}
