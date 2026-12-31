/**
 * The `omfp_eval` tool (#396): runs code in the thread's workspace host, through the kernel
 * (`kernel.workspace_eval`). A failed eval is the tool's error result, its message for the model to read.
 */

import { Type } from "typebox";
import { readReply } from "../../capability.ts";
import { type EvalParams, KernelRequests } from "../../contracts.ts";
import type { ThreadFeature } from "../feature.ts";

/** Name of the tool that runs code in the workspace host. */
export const EVAL_TOOL = "omfp_eval";

const evalParameters = Type.Object({
  code: Type.String({ description: "TypeScript: the body of a cordis plugin, with `ctx` in scope." }),
  name: Type.Optional(
    Type.String({ description: "Names the eval: a later eval with the same name replaces it and undoes its effects." }),
  ),
});

export const evalFeature: ThreadFeature = {
  name: "eval",
  extension(pi, host) {
    pi.registerTool({
      name: EVAL_TOOL,
      label: "omfp eval",
      description:
        "Runs TypeScript inside the workspace's live omfp host as the body of a cordis plugin, with `ctx` in scope. " +
        "A later eval with the same `name` replaces this one and undoes everything it registered. Returns the " +
        "printed value the code `return`s. `ctx.call(method, params)` reaches every daemon method (see " +
        "omfp://protocol/methods). What `ctx` declares: omfp://docs/init.",
      parameters: evalParameters,
      async execute(_toolCallId, params) {
        const request: EvalParams = params.name === undefined ? { code: params.code } : params;
        try {
          const { output } = readReply(
            KernelRequests.eval,
            await host.endpoint.call(KernelRequests.eval.name, request),
          );
          return { content: [{ type: "text", text: output }], details: {} };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { content: [{ type: "text", text: message }], details: {}, isError: true };
        }
      },
    });
  },
};
