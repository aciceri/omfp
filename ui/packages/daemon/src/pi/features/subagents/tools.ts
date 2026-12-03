/**
 * The agent's subagent tools (#396): `task` starts subagents in the background and answers with their ids at once;
 * `task_wait` blocks until the next of them ends, for an agent with nothing else to do. Both are registered in every
 * session that may start subagents (`runtime.ts`, `MAX_DEPTH`); every run of such a session lists the agent kinds
 * found when it starts in a system prompt section (`<subagent-kinds>`).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isObject, type JsonObject } from "@omfp/core";
import { Type } from "typebox";
import { type AgentDefinition, DEFAULT_AGENT } from "./agents.ts";
import {
  MAX_DEPTH,
  type Owner,
  Preflight,
  RESULT_MESSAGE,
  resultRecord,
  resultText,
  type Subagent,
  type Subagents,
} from "./runtime.ts";

/** Name of the tool that starts subagents. */
export const TASK_TOOL = "task";
/** Name of the tool that waits for a subagent's result. */
export const TASK_WAIT_TOOL = "task_wait";

const taskParameters = Type.Object({
  context: Type.Optional(
    Type.String({
      description: "Background shared by every task of the call, added to each subagent's system prompt.",
    }),
  ),
  tasks: Type.Array(
    Type.Object({
      task: Type.String({
        description: "The complete, self-contained assignment: what to do, where, and what to report back.",
      }),
      agent: Type.Optional(Type.String({ description: `The agent kind; default \`${DEFAULT_AGENT}\`.` })),
      name: Type.Optional(
        Type.String({ description: "A short CamelCase name, unique in the call: the subagent's id." }),
      ),
      model: Type.Optional(
        Type.String({ description: "`provider/model-id` to run it on; default: the agent kind's model, else yours." }),
      ),
    }),
    { description: "One subagent per item, all running in parallel." },
  ),
});

const waitParameters = Type.Object({
  ids: Type.Optional(
    Type.Array(Type.String(), { description: "Wait only for these subagents; default: any of yours." }),
  ),
});

/** Name of the system prompt section listing the agent kinds. */
const KINDS_SECTION = "subagent-kinds";

/** Registers `task` and `task_wait` for the session of `owner`. */
export function installSubagentTools(pi: ExtensionAPI, registry: Subagents, owner: Owner): void {
  // Every run lists the kinds found now, so a definition added during the session is offered from the next run.
  pi.on("before_agent_start", async (event) => {
    event.systemPromptOptions.sections[KINDS_SECTION] = kindsSection((await registry.agents()).values());
  });
  pi.registerTool({
    name: TASK_TOOL,
    label: "task",
    description: taskDescription(owner),
    parameters: taskParameters,
    async execute(toolCallId, params) {
      try {
        const { subagents, details } = await registry.spawn(owner, toolCallId, params.tasks, params.context);
        const lines = subagents.map((subagent) => `- \`${subagent.id}\` (${subagent.definition.name})`);
        const text =
          `Started ${subagents.length} subagent(s) in the background:\n${lines.join("\n")}\n\n` +
          "Each result reaches you as a message when that subagent ends. Keep working meanwhile; call " +
          `\`${TASK_WAIT_TOOL}\` only when you have nothing else to do until a result arrives.`;
        return { content: [{ type: "text", text }], details };
      } catch (error) {
        if (!(error instanceof Preflight)) throw error;
        return { content: [{ type: "text", text: error.message }], details: {}, isError: true };
      }
    },
  });
  pi.registerTool({
    name: TASK_WAIT_TOOL,
    label: "task wait",
    description:
      "Blocks until the next of your running subagents ends and returns its result (that result is then not " +
      "delivered again as a message). Returns at once when none of them runs. Results reach you as messages " +
      "anyway: call this only when you have nothing else to do.",
    parameters: waitParameters,
    async execute(_toolCallId, params, signal) {
      const ids = params.ids === undefined || params.ids.length === 0 ? undefined : new Set(params.ids);
      const running = [...owner.running].filter((subagent) => ids === undefined || ids.has(subagent.id));
      if (running.length === 0) {
        // A subagent that ended while no `task_wait` waited has its result queued as a follow-up, which reaches the
        // session only when its turn ends: a wait now hands it over at once rather than answering "nothing".
        const ended =
          ids === undefined
            ? [...registry.all.values()].filter((subagent) => subagent.owner === owner && subagent.status !== "running")
            : [...ids].flatMap((id) => endedOf(registry, owner, id));
        const shown = ids === undefined ? ended.filter((subagent) => queued(owner, subagent)) : ended;
        const text =
          shown.length === 0
            ? "Nothing to wait for: none of your subagents runs."
            : shown
                .map(
                  (subagent) =>
                    `${resultText(subagent)}\n\n` +
                    (queued(owner, subagent)
                      ? "(This result also reaches you as a message when your turn ends.)"
                      : "(This result was already delivered.)"),
                )
                .join("\n\n");
        return textResult(text, { results: shown.map((subagent) => resultRecord(subagent, subagent.id)) });
      }
      const subagent = await owner.next(ids, signal);
      if (subagent === undefined) return textResult("Wait interrupted.", { interrupted: true });
      return textResult(resultText(subagent), { results: [resultRecord(subagent, subagent.id)] });
    },
  });
}

function textResult(text: string, details: JsonObject) {
  return { content: [{ type: "text" as const, text }], details };
}

/** The ended subagent `id` of `owner`, if any. */
function endedOf(registry: Subagents, owner: Owner, id: string) {
  const subagent = registry.all.get(id);
  return subagent !== undefined && subagent.owner === owner && subagent.status !== "running" ? [subagent] : [];
}

/** Whether `subagent`'s result is still queued for `owner`'s session: neither given to a `task_wait` nor in it yet. */
function queued(owner: Owner, subagent: Subagent): boolean {
  return (
    !subagent.claimed &&
    !owner
      .session()
      .messages.some(
        (message) =>
          message.role === "custom" &&
          message.customType === RESULT_MESSAGE &&
          isObject(message.details) &&
          message.details.subagentId === subagent.id,
      )
  );
}

function taskDescription(owner: Owner): string {
  const nested =
    owner.depth + 1 < MAX_DEPTH
      ? "Subagents can start subagents of their own, one level deeper."
      : "Subagents you start cannot start subagents of their own.";
  return (
    "Delegates work to subagents: one per `tasks[]` item, all running in parallel in the background. Answers at once " +
    "with their ids; each result reaches you as a message when that subagent ends (or through " +
    `\`${TASK_WAIT_TOOL}\`). Subagents do not see your conversation: give each a complete, self-contained ` +
    "assignment, and put background they share in `context`. They work in this same workspace: give parallel " +
    `subagents disjoint files. ${nested} The agent kinds are listed in the system prompt (<subagent-kinds>).`
  );
}

/** The system prompt section listing the agent kinds `task` may run. */
function kindsSection(agents: Iterable<AgentDefinition>): string {
  const kinds = [...agents].map(
    (agent) => `- \`${agent.name}\`${agent.source === "bundled" ? "" : ` (${agent.source})`}: ${agent.description}`,
  );
  return [
    "<subagent-kinds>",
    `The agent kinds of the \`${TASK_TOOL}\` tool (default \`${DEFAULT_AGENT}\`):`,
    ...kinds,
    "</subagent-kinds>",
  ].join("\n");
}
