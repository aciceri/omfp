/**
 * Helpers of the agent tool tests: a real thread host on the scripted model of `faux-tools.ts`, in a temporary pi
 * environment, whose kernel side answers the features' calls (the workspace's facts, every tool call allowed).
 */

import { afterEach, beforeEach } from "bun:test";
import { fileURLToPath } from "node:url";
import { replay, type ThreadEvent, type ThreadState } from "@omfp/core";
import { type KernelCall, KernelMethodsForThreads, type ThreadInit, ThreadNotices } from "../../src/contracts.ts";
import { type AgentContext, AgentMethods } from "../../src/features/agents/contract.ts";
import { type ApprovalDecision, DECIDE_METHOD } from "../../src/features/approvals.ts";
import { Host } from "../../src/supervisor.ts";
import { conversationWith, decodeEvent, PiSandbox } from "../thread/support.ts";

const SCRIPT = fileURLToPath(new URL("./faux-tools.ts", import.meta.url));

/** The hosts of the current test, stopped after it. */
const started: Host[] = [];

/** Installs the sandbox per test; `init()` is the init of the test's thread. */
export function useSandbox(): { init(): ThreadInit } {
  let sandbox: PiSandbox | undefined;
  beforeEach(() => {
    sandbox = new PiSandbox();
  });
  afterEach(() => {
    for (const host of started.splice(0)) host.stop();
    sandbox?.dispose();
  });
  return {
    init() {
      if (sandbox === undefined) throw new Error("no sandbox outside a test");
      return sandbox.init(SCRIPT);
    },
  };
}

/** A started thread host whose events are collected; `prompt` resolves with the state once that run settled. */
export async function thread(init: ThreadInit, callKernel?: (method: string, params: unknown) => unknown) {
  const events: ThreadEvent[] = [];
  let settled = Promise.withResolvers<void>();
  const host = new Host(
    {
      name: "thread/agent-tools-test",
      entry: new URL("../../src/hosts/thread.ts", import.meta.url),
      init,
      deadlineMs: 10_000,
      heartbeatMs: 1_000,
      maxRestarts: 0,
      restartWindowMs: 60_000,
    },
    {
      attach(endpoint) {
        endpoint.handle(KernelMethodsForThreads.eval, () => ({ output: "" }));
        endpoint.handle(KernelMethodsForThreads.call, (params) => {
          const { method, params: args } = params as KernelCall;
          if (method === AgentMethods.context) {
            return {
              threadId: init.threadId,
              workspace: { id: init.workspaceId, name: "workspace", path: init.cwd },
              agentsFiles: [],
            } satisfies AgentContext;
          }
          if (method === DECIDE_METHOD) return { mode: "yolo", decision: "allow" } satisfies ApprovalDecision;
          return callKernel?.(method, args) ?? null;
        });
        endpoint.onNotice(ThreadNotices.event, (payload) => {
          const event = payload as ThreadEvent;
          events.push(event);
          if (event.kind === "pi" && event.event.type === "agent_settled") settled.resolve();
        });
      },
    },
  );
  started.push(host);
  await host.start();
  return {
    host,
    events,
    async prompt(text: string): Promise<ThreadState> {
      settled = Promise.withResolvers<void>();
      await conversationWith(host).say({ text, when: "alone" });
      await settled.promise;
      for (const event of events) decodeEvent(event);
      return replay(events);
    },
  };
}
