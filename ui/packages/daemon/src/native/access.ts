/**
 * Kernel side of a native session's OMFP tools. Bind requests to this thread and this turn. A window's
 * one-shot answer cannot move a request to a different tool, account or registration (DMN-1738).
 */
import { activity, decode, type ThreadEvent } from "@omfp/core";
import { ToolDecision } from "../agent/approval.ts";
import type { Binding } from "../agent/binding.ts";
import { type InteractionAnswer, LONG_CALL_DEADLINE_MS } from "../agent/conversation.ts";
import {
  customizationRequest,
  customizationTools,
  type InvokeCustomization,
  isCustomizationTool,
} from "../agent/customizations.ts";
import { callTask, taskTools } from "../agent/tasks.ts";
import { serve } from "../capability.ts";
import { type ToolCall, type ToolRun, WorkspaceMethods } from "../contracts.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";
import { type Endpoint, RpcFailure } from "../rpc.ts";
import { WorkspaceTools } from "./port.ts";
import { resolveProfile } from "./profiles.ts";
import type { Invocation } from "./tools.ts";

const { str, struct, object, arrayOf, where } = decode;
const catalog = struct({
  activation: where(str, (s) => /^[a-f0-9-]{36}$/.test(s)),
  tools: arrayOf(struct({ name: str, description: str, parameters: object })),
});
const answerText = struct({ output: str });
const proposal = struct({ id: where(str, (s) => /^[a-f0-9-]{36}$/.test(s)) });
const activated = struct({ activation: str, output: str });
const reply = struct({
  content: arrayOf(
    decode.tagged("type", {
      text: struct({ type: decode.oneOf(["text"]), text: str }),
      image: struct({ type: decode.oneOf(["image"]), mimeType: str, data: str }),
    }),
  ),
});

function denied() {
  return new RpcFailure(
    "unauthorized",
    "OMFP did not authorize this tool for this turn. No action was sent. Check the profile and workspace policy.",
  );
}

export class ToolAccess {
  #turn: AbortController | undefined;
  #endpoint: Endpoint | undefined;
  readonly #requests = new Map<string, AbortController>();
  readonly #questions = new Map<string, (answer: InteractionAnswer) => void>();
  constructor(
    private readonly binding: Binding,
    private readonly configDir: string | undefined,
    private readonly invokeCustomization: InvokeCustomization,
    private readonly prior?: Binding,
  ) {}
  observe(event: ThreadEvent) {
    const step = activity(event);
    if (step?.type === "agent_start") {
      this.#turn?.abort();
      this.#turn = new AbortController();
    }
    if (step?.type === "agent_settled" || (event.kind === "process" && event.state.state !== "running")) {
      this.#turn?.abort();
      this.#turn = undefined;
    }
  }
  answer(answer: InteractionAnswer) {
    const accept = this.#questions.get(answer.interactionId);
    if (!accept) return false;
    accept(answer);
    return true;
  }
  attach(endpoint: Endpoint, thread: ThreadRuntime) {
    this.#endpoint = endpoint;
    serve(endpoint, WorkspaceTools, {
      invoke: async ({ id, tool }) => {
        if (endpoint !== this.#endpoint || this.#requests.has(id) || this.#requests.size >= 16 || !this.#turn)
          throw denied();
        const local = new AbortController();
        const signal = AbortSignal.any([local.signal, this.#turn.signal]);
        this.#requests.set(id, local);
        try {
          return await this.#execute(thread, tool, id, signal);
        } finally {
          this.#requests.delete(id);
        }
      },
      cancel: (id) => {
        if (endpoint === this.#endpoint) this.#requests.get(id)?.abort();
        return null;
      },
    });
  }
  async #execute(thread: ThreadRuntime, tool: Invocation, id: string, signal: AbortSignal) {
    const ws = thread.workspace;
    const permit = thread.permit;
    const guard = () => {
      if (
        signal.aborted ||
        !thread.authorized ||
        thread.permit !== permit ||
        thread.workspace !== ws ||
        thread.hostState !== "running" ||
        thread.state.settled ||
        this.binding.identity.tools !== "omfp"
      )
        throw denied();
      resolveProfile(this.configDir, ws.path, this.binding, this.prior);
    };
    guard();
    if (tool.name === "omfp_catalog") {
      const value = await ws.callHost(WorkspaceMethods.toolCatalog, null, undefined, guard);
      guard();
      const menu = catalog(value);
      const builtins = permit ? [...customizationTools, ...taskTools] : customizationTools;
      return JSON.stringify({
        activation: menu.activation,
        ...(permit && { pool: permit.pool }),
        tools: [...builtins, ...menu.tools.filter((tool) => !builtins.some((t) => t.name === tool.name))],
      });
    }
    const { activation } = tool.input;
    const before: ToolCall = {
      threadId: thread.id,
      tool: tool.name === "omfp_eval" ? tool.name : tool.input.name,
      args: tool.name === "omfp_eval" ? tool.input : tool.input.args,
    };
    const decision = decode.decodeOrUndefined(
      ToolDecision,
      await ws.callHost(WorkspaceMethods.toolBefore, before, undefined, guard),
    );
    guard();
    if (!decision || decision === "deny") throw denied();
    const ask = decision === "allow" ? undefined : decision.ask;
    if (this.binding.identity.access === "full") {
      if (ask !== undefined) {
        permit?.requireInput?.();
        throw denied();
      }
    } else if (!(await this.#confirm(thread, before, signal, ask))) throw denied();
    guard();
    if (tool.name === "omfp_eval") {
      if (tool.input.mode === "live") {
        if (this.binding.identity.access !== "full") throw denied();
        const result = await ws.callHost(WorkspaceMethods.eval, tool.input, undefined, guard);
        guard();
        return answerText(result).output;
      }
      const { id } = proposal(await ws.callHost(WorkspaceMethods.prepare, tool.input, undefined, guard));
      try {
        const result = await ws.callHost(WorkspaceMethods.activate, id, undefined, guard);
        guard();
        return JSON.stringify(activated(result));
      } catch (error) {
        // A failed worker takes its drafts with it. Unclaimed drafts expire in the worker.
        if (ws.host.state === "running") void ws.callHost(WorkspaceMethods.discard, id).catch(() => {});
        throw error;
      }
    }
    const { name, args } = tool.input;
    if (isCustomizationTool(name) || (thread.row.swarmId && taskTools.some((t) => t.name === name))) {
      const menu = catalog(await ws.callHost(WorkspaceMethods.toolCatalog, null, undefined, guard));
      guard();
      if (menu.activation !== activation) throw denied();
      if (isCustomizationTool(name)) {
        const result = await this.invokeCustomization(customizationRequest(name, args, ws.id));
        guard();
        return JSON.stringify(result);
      }
      return callTask(permit, name, args);
    }
    const run: ToolRun = {
      activation,
      runId: `${thread.id}/${id}`,
      toolCallId: id,
      threadId: thread.id,
      name: tool.input.name,
      args: tool.input.args,
    };
    const cancel = () => {
      if (ws.host.state === "running")
        void ws.callHost(WorkspaceMethods.toolCancel, { runId: run.runId }).catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const result = await ws.callHost(WorkspaceMethods.toolRun, run, LONG_CALL_DEADLINE_MS, guard);
      guard();
      return JSON.stringify(reply(result).content);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
  async #confirm(thread: ThreadRuntime, request: ToolCall, signal: AbortSignal, ask: string | undefined) {
    const message = JSON.stringify(request.args);
    if (message.length > 8192 || signal.aborted) return false;
    const id = crypto.randomUUID(),
      pending = Promise.withResolvers<boolean>();
    const cancel = () => {
      if (!this.#questions.delete(id)) return;
      thread.push({ kind: "interaction_cancelled", id });
      pending.resolve(false);
    };
    this.#questions.set(id, ({ response, resolution }) => {
      this.#questions.delete(id);
      thread.push({ kind: "interaction_resolved", id, resolution });
      pending.resolve("confirmed" in response && response.confirmed === true);
    });
    signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, LONG_CALL_DEADLINE_MS - 1000);
    try {
      thread.push({
        kind: "interaction",
        request: {
          method: "confirm",
          id,
          title: `Allow OMFP to run ${request.tool}?`,
          message: ask ? `${ask}\n${message}` : message,
        },
      });
      return await pending.promise;
    } finally {
      signal.removeEventListener("abort", cancel);
      clearTimeout(timer);
      this.#questions.delete(id);
    }
  }
}
