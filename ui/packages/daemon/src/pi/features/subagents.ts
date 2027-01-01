/**
 * Subagents (#396, AGT-422): the `task` and `task_wait` tools of a thread whose depth is below `ThreadInit.maxDepth`
 * (`subagents/tools.ts`), the agent kinds they may run (`subagents/agents.ts`), and the delivery of its children's
 * results: the kernel (`features/subagents.ts`) calls `subagents.deliver` once it is time, and the results come to the
 * session as one `subagent_result` message that starts a turn (AGT-382).
 */

import { Children } from "../../agent/operations.ts";
import { RESULT_MESSAGE } from "../../agent/subagents.ts";
import { serve } from "../../capability.ts";
import { RpcFailure } from "../../rpc.ts";
import { promptFailureEvent } from "../adapter.ts";
import type { ThreadFeature } from "../feature.ts";
import { requireUsableModel } from "./models.ts";
import { installSubagentTools } from "./subagents/tools.ts";

export const subagentsFeature: ThreadFeature = {
  name: "subagents",
  extension(pi, host) {
    if (host.init.depth < host.init.maxDepth) installSubagentTools(pi, host);
  },
  attach(host) {
    serve(host.endpoint, Children, {
      deliver: ({ text, details }) => {
        if (host.isStopping?.() === true) {
          throw new RpcFailure("conflict", "This thread is stopping. Subagent results will wait until it settles.");
        }
        requireUsableModel(host);
        // Answered at once: the promise settles only once the turn the message starts ended.
        host
          .session()
          .sendCustomMessage(
            { customType: RESULT_MESSAGE, content: text, display: true, details },
            { triggerTurn: true, deliverAs: "followUp" },
          )
          .catch((error: unknown) => {
            host.emit(promptFailureEvent(error instanceof Error ? error.message : String(error)));
          });
        return null;
      },
    });
  },
};
