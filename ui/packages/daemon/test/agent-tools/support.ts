/**
 * Helpers of the agent tool tests: a real thread host on the scripted model of `faux-tools.ts`, in a temporary pi
 * environment, whose kernel side answers the features' calls (the workspace's facts, every tool call allowed).
 */

import { fileURLToPath } from "node:url";
import { replay, type ThreadEvent, type ThreadState } from "@omfp/core";
import type { ThreadInit } from "../../src/contracts.ts";
import { conversationWith, useThreadHosts } from "../thread/support.ts";

const SCRIPT = fileURLToPath(new URL("./faux-tools.ts", import.meta.url));

/** Each test owns its hosts, including the ones a recovery test restarts. */
export function useSandbox(script = SCRIPT) {
  const scope = useThreadHosts(script);
  return Object.freeze({ init: scope.init, thread });

  /** Collect events until the run settles, then replay them using the window's reducer. */
  async function thread(init: ThreadInit = scope.init(), callKernel?: (method: string, params: unknown) => unknown) {
    const events: ThreadEvent[] = [];
    let settled = Promise.withResolvers<void>();
    const host = scope.host(init, {
      eval: () => ({ output: "" }),
      ...(callKernel && { call: callKernel }),
      event(event) {
        events.push(event);
        if (event.kind === "pi" && event.event.type === "agent_settled") settled.resolve();
      },
    });
    await host.start();
    return {
      host,
      events,
      async prompt(text: string): Promise<ThreadState> {
        settled = Promise.withResolvers<void>();
        await conversationWith(host).say({ text, when: "alone" });
        await settled.promise;
        return replay(events);
      },
    };
  }
}
