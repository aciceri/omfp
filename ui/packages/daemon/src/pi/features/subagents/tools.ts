/**
 * The agent's subagent tools (#396, AGT-380, AGT-383, AGT-422): `task` starts subagents, each a child thread of this
 * one (`subagents.start`: the kernel creates and follows them), and answers at once with their thread ids; `task_wait`
 * blocks until the next of them ends (`subagents.wait`), for an agent whose next step needs that result, never to keep
 * its turn alive (AGT-521). A thread has both while its depth is below `ThreadInit.maxDepth` (AGT-384, AGT-411);
 * every run lists the agent kinds found when it starts in a system prompt section (`<subagent-kinds>`). This host
 * checks a call (kinds, names, models) before the kernel creates anything, and resolves each child's model and agent
 * kind: the kernel only stores them.
 */

import type { Model } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { decode, type JsonObject } from "@omfp/core";
import { Type } from "typebox";
import {
  CHILD_BATCH_LIMIT,
  type StartAnswer,
  type StartItem,
  type StartParams,
  SUBAGENT_EFFORT_LEVELS,
  SubagentKernelMethods,
  type UserAgentsDir,
  type WaitAnswer,
} from "../../../agent/subagents.ts";
import { taskMethod, taskTools } from "../../../agent/tasks.ts";
import type { ThreadHostContext } from "../../feature.ts";
import { toolAllowlist } from "../../tool-names.ts";
import { callKernel, textResult } from "../tools/common.ts";
import { type AgentDefinition, DEFAULT_AGENT, discoverAgents } from "./agents.ts";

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
        Type.String({ description: "A short CamelCase name, unique in the call: the subagent thread's title." }),
      ),
      model: Type.Optional(
        Type.String({ description: "`provider/model-id` to run it on; default: the agent kind's model, else yours." }),
      ),
      interactive: Type.Optional(
        Type.Boolean({
          description:
            "Whether the user may also send it messages from their windows (default false: they can watch it, " +
            "only you steer it; it can still ask them).",
        }),
      ),
      budget: Type.Optional(
        Type.Integer({
          minimum: 1,
          description:
            "Soft cap on its model requests: at the cap it is told to wrap up; well past it, it is stopped and its " +
            "result says so.",
        }),
      ),
      effort: Type.Optional(
        Type.Enum(SUBAGENT_EFFORT_LEVELS, {
          description: "Its thinking level, clamped to what its model supports; default: yours.",
        }),
      ),
    }),
    { maxItems: CHILD_BATCH_LIMIT, description: "One subagent per item, all running in parallel." },
  ),
});

const waitParameters = Type.Object({
  ids: Type.Optional(
    Type.Array(Type.String(), { description: "Wait only for these subagents (thread ids or names); default: any." }),
  ),
});

/** Name of the system prompt section listing the agent kinds. */
const KINDS_SECTION = "subagent-kinds";

/** One item of a `task` call. */
interface TaskItem {
  task: string;
  agent?: string;
  name?: string;
  model?: string;
  interactive?: boolean;
  budget?: number;
  effort?: StartItem["effort"];
}

/** Why a `task` call was refused before any subagent started. */
class Preflight extends Error {}

/** Registers `task` and `task_wait` for the thread of `host`. */
export function installSubagentTools(pi: ExtensionAPI, host: ThreadHostContext): void {
  if (host.init.swarm) {
    for (const tool of taskTools)
      pi.registerTool({
        ...tool,
        label: tool.name,
        description: `${tool.description} Available pool names: ${host.init.swarm.join(", ")}.`,
        async execute(_id, params) {
          const reply = await callKernel<unknown>(host, taskMethod, { name: tool.name, args: params });
          return textResult(decode.str(reply), {});
        },
      });
    return;
  }
  const agents = agentKinds(host);
  // Every run lists the kinds found now, so a definition added during the session is offered from the next run.
  // A tool list without `task` is told of no agent kinds (AGT-502).
  const listed = toolAllowlist(host.init);
  pi.on("before_agent_start", async (event) => {
    if (listed !== undefined && !listed.includes(TASK_TOOL)) return;
    event.systemPromptOptions.sections[KINDS_SECTION] = kindsSection((await agents()).values());
  });
  pi.registerTool({
    name: TASK_TOOL,
    label: "task",
    description: taskDescription(host.init.depth, host.init.maxDepth),
    parameters: taskParameters,
    async execute(toolCallId, params) {
      let tasks: StartItem[];
      try {
        tasks = plan(host.session(), await agents(), params.tasks, params.context);
      } catch (error) {
        if (!(error instanceof Preflight)) throw error;
        return { ...textResult(error.message, {}), isError: true };
      }
      const started = await callKernel<StartAnswer>(host, SubagentKernelMethods.start, {
        toolCallId,
        tasks,
      } satisfies StartParams);
      const lines = started.children.map((child) => `- \`${child.threadId}\` ${child.key} (${child.agent})`);
      const text =
        `Started ${started.children.length} subagent thread(s) in the background:\n${lines.join("\n")}\n\n` +
        "Each result reaches you as a message when that subagent ends, also after your turn ended. Keep working " +
        "meanwhile, or end your turn when nothing else is left; call " +
        `\`${TASK_WAIT_TOOL}\` only when your very next step needs a result. Steer one with ` +
        "`thread.steer` through `omfp_call`.";
      return textResult(text, started.details);
    },
  });
  pi.registerTool({
    name: TASK_WAIT_TOOL,
    label: "task wait",
    description:
      "Blocks until the next of your running subagents ends and returns its result (that result is then not " +
      "delivered again as a message). Returns at once when none of them runs. Each result reaches you as a message " +
      "anyway, also after your turn ended: never call this just to keep your turn alive or to wait for results " +
      "(open todo items included); end your turn instead. Call it only when your very next step needs that result " +
      "and nothing else can be done meanwhile.",
    parameters: waitParameters,
    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) return textResult<JsonObject>("Wait interrupted.", { interrupted: true });
      // The kernel's wait lasts until a result: an abort ends it there, by its id.
      const waitId = crypto.randomUUID();
      const onAbort = () => {
        // Best effort: a kernel that cannot take it has no wait left to end.
        host.callKernel(SubagentKernelMethods.waitCancel, { waitId }).catch(() => undefined);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const ids = params.ids === undefined || params.ids.length === 0 ? {} : { ids: params.ids };
        const answer = await callKernel<WaitAnswer>(host, SubagentKernelMethods.wait, { ...ids, waitId });
        return textResult<JsonObject>(
          answer.text,
          answer.interrupted === true ? { interrupted: true } : { results: answer.results },
        );
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    },
  });
}

/**
 * The agent kinds usable now (their files are read again on every call). A kernel that does not answer where the
 * user's definitions are (`null`, or a failed call, asked again next time) leaves them out.
 */
function agentKinds(host: ThreadHostContext): () => Promise<Map<string, AgentDefinition>> {
  let userDir: Promise<string | undefined> | undefined;
  return async () => {
    userDir ??= host.callKernel(SubagentKernelMethods.userDir, {}).then(
      (result) => (result as UserAgentsDir | null)?.dir ?? undefined,
      () => {
        userDir = undefined;
        return undefined;
      },
    );
    return discoverAgents(host.init.cwd, await userDir);
  };
}

/** The children of a `task` call; throws `Preflight` when the call is invalid (AGT-380). */
function plan(
  parent: AgentSession,
  agents: ReadonlyMap<string, AgentDefinition>,
  items: readonly TaskItem[],
  context: string | undefined,
): StartItem[] {
  const parentModel = parent.model;
  if (parentModel === undefined) throw new Preflight("this session has no model to give its subagents");
  if (items.length === 0) throw new Preflight("`tasks` is empty: give at least one task");
  const shared = context === undefined || context.trim() === "" ? "" : `# Shared context\n\n${context.trim()}`;
  const names = new Set<string>();
  return items.map((item, position) => {
    const task = item.task.trim();
    if (task === "") throw new Preflight(`task ${position + 1} is empty`);
    const kind = item.agent?.trim() || DEFAULT_AGENT;
    const definition = agents.get(kind);
    if (definition === undefined) {
      throw new Preflight(`unknown agent kind \`${kind}\`; available: ${[...agents.keys()].join(", ")}`);
    }
    const name = item.name?.trim() || undefined;
    if (name !== undefined) {
      if (names.has(name.toLowerCase())) throw new Preflight(`two tasks are named \`${name}\``);
      names.add(name.toLowerCase());
    }
    const explicit = item.model?.trim() || undefined;
    const model =
      explicit !== undefined ? exactModel(parent, parentModel, explicit) : agentModel(parent, parentModel, definition);
    if (explicit !== undefined && model === undefined) {
      throw new Preflight(`unknown model \`${explicit}\`: use \`provider/model-id\``);
    }
    return {
      key: name ?? String(position + 1),
      task,
      ...(name === undefined ? {} : { title: name }),
      readOnly: item.interactive !== true,
      agent: {
        name: definition.name,
        prompt: [definition.systemPrompt, shared].filter((part) => part !== "").join("\n\n"),
        // A kind without `tools` runs the caller's: `task` among them stays only where the child's depth allows it.
        tools: definition.tools ?? parent.getActiveToolNames(),
      },
      ...(model === undefined ? {} : { model: { provider: model.provider, modelId: model.id } }),
      ...(item.budget === undefined ? {} : { budget: item.budget }),
      ...(item.effort === undefined ? {} : { effort: item.effort }),
    };
  });
}

/** `provider/id`, else an id of the parent's provider; `undefined` when the catalog has neither. */
function exactModel(parent: AgentSession, parentModel: Model<string>, selector: string): Model<string> | undefined {
  const runtime = parent.modelRuntime;
  const slash = selector.indexOf("/");
  if (slash > 0) return runtime.getModel(selector.slice(0, slash), selector.slice(slash + 1));
  return runtime.getModel(parentModel.provider, selector);
}

/**
 * The model of an agent definition: exact (`exactModel`), else the newest Anthropic model whose id has the selector
 * (Claude Code's `sonnet`, `opus`, `haiku`); `undefined` (the parent's) when it names none or nothing matches.
 */
function agentModel(
  parent: AgentSession,
  parentModel: Model<string>,
  definition: AgentDefinition,
): Model<string> | undefined {
  const selector = definition.model;
  if (selector === undefined) return undefined;
  const exact = exactModel(parent, parentModel, selector);
  if (exact !== undefined) return exact;
  const alias = selector.toLowerCase();
  const ids = parent.modelRuntime
    .getAllModels("anthropic")
    .map((model) => model.id)
    .filter((id) => id.includes(alias))
    .sort();
  const newest = ids.at(-1);
  return newest === undefined ? undefined : parent.modelRuntime.getModel("anthropic", newest);
}

function taskDescription(depth: number, maxDepth: number): string {
  const deeper = maxDepth - depth - 1;
  const nested =
    deeper <= 0
      ? "Subagents you start cannot start subagents of their own."
      : `Subagents can start subagents of their own, ${deeper === 1 ? "one level" : `${deeper} levels`} deeper.`;
  return (
    "Delegates work to subagents: one per `tasks[]` item, all running in parallel in the background, each in a " +
    "thread of its own nested under yours (the user can watch it; `interactive` lets them also message it). Answers " +
    "at once with their thread ids; each result reaches you as a message when that subagent ends (or through " +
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
