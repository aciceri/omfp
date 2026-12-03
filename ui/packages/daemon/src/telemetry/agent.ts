/**
 * Telemetry of a thread host's agent (DMN-1266, DMN-1267), from pi's session events, following the OpenTelemetry
 * GenAI semantic conventions:
 *
 * - a turn is an `invoke_agent` span, from the prompt that starts it (a child of the `thread.prompt` call, so of the
 *   window's or the parent agent's request) or the run pi starts on its own, until pi settles; the prompt runs in its
 *   context, so the kernel calls the agent makes belong to it. It carries the thread, its depth, its agent kind and
 *   the turn's totals (tokens, cost, requests);
 * - each model request is a `chat <model>` client span from the step's start to the reply's end: provider, requested
 *   and answering model, finish reason, input and output tokens (`gen_ai.usage.*`, input counting cache reads and
 *   writes) and the cost as `omfp.cost.usd`; a failed one has the error status and a log record;
 * - each tool call is an `execute_tool <name>` span (a nested call, e.g. from `codemode`, under its parent's), with the
 *   approval decision; the omfp tools run in its context (`inTool`), so a plugin tool or a URI read in the workspace
 *   host is part of it; its approval is an `approval` child span.
 *
 * Prompts, replies, tool arguments and results are attributes (`gen_ai.input.messages`, `gen_ai.output.messages`,
 * `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`) only with `telemetry.includeContent`. Metrics:
 * `omfp.threads.active`, `omfp.model.requests`, `omfp.model.tokens`, `omfp.model.cost`,
 * `gen_ai.client.operation.duration`, `omfp.tool.duration`, `omfp.errors`.
 */

import type { AgentSessionEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Attributes, type Context, context, type Span, SpanKind, trace } from "@opentelemetry/api";
import type { ThreadInit } from "../contracts.ts";
import {
  activeThreads,
  countError,
  emitLog,
  endSpan,
  includeContent,
  instruments,
  Severity,
  tracer,
} from "./signals.ts";

/** The model a step asks: pi's provider and model id. */
export interface StepModel {
  provider: string;
  id: string;
}

interface Timed {
  span: Span;
  /** `performance.now()` at its start. */
  started: number;
}

interface Turn extends Timed {
  context: Context;
  input: number;
  output: number;
  cost: number;
  requests: number;
}

/** The pi message of a session event, loosely typed: the converters read any role. */
type Message = { role: string; content?: unknown; [key: string]: unknown };

/** One thread host's agent telemetry. */
export class AgentTelemetry {
  #turn: Turn | undefined;
  #step: (Timed & { model: StepModel | undefined }) | undefined;
  readonly #tools = new Map<string, Timed & { name: string }>();

  constructor(
    private readonly init: ThreadInit,
    /** The model the next step asks. */
    private readonly model: () => StepModel | undefined,
    /** The session's messages, for `gen_ai.input.messages`. */
    private readonly messages: () => readonly object[],
  ) {}

  /** Runs `start` (pi's `prompt`) in the turn's context; a prompt while a turn runs (steering, a follow-up) joins it. */
  prompt<T>(text: string, start: () => T): T {
    const joining = this.#turn !== undefined;
    const turn = this.#ensureTurn(context.active());
    if (includeContent()) {
      const input = messagesJson([{ role: "user", content: text }]);
      if (joining) turn.span.addEvent("gen_ai.user.message", { "gen_ai.input.messages": input });
      else turn.span.setAttribute("gen_ai.input.messages", input);
    }
    return context.with(turn.context, start);
  }

  /** A prompt pi refused or that failed: the turn ends with it unless a run goes on (`running`). */
  promptFailed(message: string, running: boolean): void {
    const turn = this.#turn;
    emitLog(`prompt failed: ${message}`, Severity.error, { "omfp.thread.id": this.init.threadId }, turn?.context);
    if (!running) this.#endTurn({ code: "prompt_failed", message });
  }

  /** pi is done with a prompt: a prompt that ran no turn (a command) ends the turn it opened unless a run goes on. */
  promptDone(running: boolean): void {
    if (!running) this.#endTurn();
  }

  /** The host goes before the turn settled: the turn, its step and its calls end as interrupted. */
  interrupt(): void {
    this.#endTurn({ code: "interrupted", message: "the thread's host stopped" });
  }

  /** Runs a tool's execution in its `execute_tool` span's context (the active one when pi did not announce it). */
  inTool<T>(toolCallId: string, run: () => T): T {
    const tool = this.#tools.get(toolCallId);
    return tool === undefined ? run() : context.with(trace.setSpan(context.active(), tool.span), run);
  }

  /**
   * Runs the approval of a tool call in an `approval` span under the call's span; `decide` reports the mode, whether
   * the user was asked, and whether the call runs.
   */
  async approval<T>(
    toolCallId: string,
    tool: string,
    decide: (record: (mode: string, asked: boolean) => void) => Promise<T>,
    allowed: (result: T) => boolean,
  ): Promise<T> {
    const call = this.#tools.get(toolCallId);
    const parent =
      call === undefined ? (this.#turn?.context ?? context.active()) : trace.setSpan(context.active(), call.span);
    const span = tracer().startSpan(
      "approval",
      { attributes: { "gen_ai.tool.name": tool, "gen_ai.tool.call.id": toolCallId } },
      parent,
    );
    try {
      const result = await context.with(trace.setSpan(parent, span), () =>
        decide((mode, asked) => span.setAttributes({ "omfp.approval.mode": mode, "omfp.approval.asked": asked })),
      );
      const decision = allowed(result) ? "allow" : "deny";
      span.setAttribute("omfp.approval.decision", decision);
      call?.span.setAttribute("omfp.approval.decision", decision);
      endSpan(span);
      return result;
    } catch (error) {
      endSpan(span, { code: "internal", message: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  /** Follows one session event. */
  event(event: AgentSessionEvent): void {
    switch (event.type) {
      case "agent_start":
        this.#ensureTurn(context.active());
        return;
      case "turn_start":
        this.#startStep();
        return;
      case "message_end":
        if (event.message.role === "assistant") this.#endStep(event.message as unknown as Message);
        return;
      case "turn_end":
        // A step without a reply (aborted before it answered).
        if (this.#step !== undefined) this.#endStep(undefined);
        return;
      case "tool_execution_start":
        this.#startTool(event.toolCallId, event.toolName, event.args, event.parentToolCallId);
        return;
      case "tool_execution_end":
        this.#endTool(event.toolCallId, event.result, event.isError);
        return;
      case "agent_settled":
        this.#endTurn(event.aborted ? { code: "aborted", message: "the turn was aborted" } : undefined);
        return;
      default:
        return;
    }
  }

  #ensureTurn(parent: Context): Turn {
    if (this.#turn !== undefined) return this.#turn;
    const span = tracer().startSpan(
      `invoke_agent ${this.init.agent?.name ?? "omfp"}`,
      {
        kind: SpanKind.INTERNAL,
        attributes: {
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.agent.name": this.init.agent?.name ?? "omfp",
          "gen_ai.conversation.id": this.init.threadId,
          "omfp.thread.id": this.init.threadId,
          "omfp.workspace.id": this.init.workspaceId,
          "omfp.thread.depth": this.init.depth,
        },
      },
      parent,
    );
    const turn: Turn = {
      span,
      started: performance.now(),
      context: trace.setSpan(parent, span),
      input: 0,
      output: 0,
      cost: 0,
      requests: 0,
    };
    this.#turn = turn;
    activeThreads.count++;
    return turn;
  }

  #endTurn(failure?: { code: string; message: string }): void {
    const turn = this.#turn;
    if (turn === undefined) return;
    // The step and the calls the turn cuts short count in its totals.
    if (this.#step !== undefined) this.#endStep(undefined);
    for (const id of [...this.#tools.keys()]) this.#endTool(id, undefined, true);
    this.#turn = undefined;
    activeThreads.count--;
    turn.span.setAttributes({
      "gen_ai.usage.input_tokens": turn.input,
      "gen_ai.usage.output_tokens": turn.output,
      "omfp.cost.usd": turn.cost,
      "omfp.model.requests": turn.requests,
    });
    if (includeContent()) {
      const last = (this.messages() as readonly Message[]).findLast((message) => message.role === "assistant");
      if (last !== undefined) turn.span.setAttribute("gen_ai.output.messages", messagesJson([last]));
    }
    endSpan(turn.span, failure);
  }

  #startStep(): void {
    if (this.#step !== undefined) this.#endStep(undefined);
    const turn = this.#turn ?? this.#ensureTurn(context.active());
    const model = this.model();
    const span = tracer().startSpan(
      model === undefined ? "chat" : `chat ${model.id}`,
      {
        kind: SpanKind.CLIENT,
        attributes: {
          "gen_ai.operation.name": "chat",
          ...(model === undefined
            ? {}
            : {
                "gen_ai.provider.name": model.provider,
                "gen_ai.system": model.provider,
                "gen_ai.request.model": model.id,
              }),
        },
      },
      turn.context,
    );
    this.#step = { span, started: performance.now(), model };
  }

  /** Ends the current step with its reply (`undefined`: none came). */
  #endStep(reply: Message | undefined): void {
    const step = this.#step;
    if (step === undefined) return;
    this.#step = undefined;
    const usage = (reply?.usage ?? {}) as Partial<Record<"input" | "output" | "cacheRead" | "cacheWrite", number>> & {
      cost?: { total?: number };
    };
    const provider = typeof reply?.provider === "string" ? reply.provider : step.model?.provider;
    const requested = step.model?.id ?? (typeof reply?.model === "string" ? reply.model : undefined);
    const stop = typeof reply?.stopReason === "string" ? reply.stopReason : "aborted";
    const input = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    const output = usage.output ?? 0;
    const cost = usage.cost?.total ?? 0;
    const model: Attributes = {
      ...(provider === undefined ? {} : { "gen_ai.provider.name": provider }),
      ...(requested === undefined ? {} : { "gen_ai.request.model": requested }),
    };
    const failed = stop === "error" || stop === "aborted";
    if (reply !== undefined) {
      step.span.setAttributes({
        ...model,
        ...(typeof reply.model === "string" ? { "gen_ai.response.model": reply.model } : {}),
        ...(typeof reply.responseId === "string" ? { "gen_ai.response.id": reply.responseId } : {}),
        "gen_ai.response.finish_reasons": [stop],
        "gen_ai.usage.input_tokens": input,
        "gen_ai.usage.output_tokens": output,
        "gen_ai.usage.cache_read.input_tokens": usage.cacheRead ?? 0,
        "gen_ai.usage.cache_creation.input_tokens": usage.cacheWrite ?? 0,
        "omfp.cost.usd": cost,
      });
      if (includeContent()) {
        const history = (this.messages() as readonly Message[]).filter(
          (message) => message !== reply && message.timestamp !== reply.timestamp,
        );
        step.span.setAttributes({
          "gen_ai.input.messages": messagesJson(history as unknown as Message[]),
          "gen_ai.output.messages": messagesJson([reply]),
        });
      }
    }
    const meters = instruments();
    meters.modelRequests.add(1, failed ? { ...model, "error.type": stop } : model);
    meters.tokens.add(input, { ...model, "gen_ai.token.type": "input" });
    meters.tokens.add(output, { ...model, "gen_ai.token.type": "output" });
    meters.cost.add(cost, model);
    meters.modelDuration.record((performance.now() - step.started) / 1000, model);
    const turn = this.#turn;
    if (turn !== undefined) {
      turn.input += input;
      turn.output += output;
      turn.cost += cost;
      turn.requests++;
    }
    if (failed) {
      const message =
        typeof reply?.errorMessage === "string" ? reply.errorMessage : "the request ended without a reply";
      countError("model", stop);
      emitLog(`model request failed: ${message}`, Severity.error, model, trace.setSpan(context.active(), step.span));
      endSpan(step.span, { code: stop, message });
    } else {
      endSpan(step.span);
    }
  }

  #startTool(toolCallId: string, name: string, args: unknown, parentToolCallId: string | undefined): void {
    const parentTool = parentToolCallId === undefined ? undefined : this.#tools.get(parentToolCallId);
    const parent =
      parentTool !== undefined
        ? trace.setSpan(context.active(), parentTool.span)
        : (this.#turn ?? this.#ensureTurn(context.active())).context;
    const span = tracer().startSpan(
      `execute_tool ${name}`,
      {
        kind: SpanKind.INTERNAL,
        attributes: {
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": name,
          "gen_ai.tool.call.id": toolCallId,
          ...(includeContent() ? { "gen_ai.tool.call.arguments": JSON.stringify(args ?? null) } : {}),
        },
      },
      parent,
    );
    this.#tools.set(toolCallId, { span, started: performance.now(), name });
  }

  #endTool(toolCallId: string, result: unknown, isError: boolean): void {
    const tool = this.#tools.get(toolCallId);
    if (tool === undefined) return;
    this.#tools.delete(toolCallId);
    if (includeContent() && result !== undefined) tool.span.setAttribute("gen_ai.tool.call.result", resultText(result));
    const attributes: Attributes = {
      "gen_ai.tool.name": tool.name,
      ...(isError ? { "error.type": "tool_error" } : {}),
    };
    instruments().toolDuration.record((performance.now() - tool.started) / 1000, attributes);
    if (isError) {
      countError("tool", "tool_error");
      // The failure's output is content: without `includeContent`, only that it failed.
      const message =
        result === undefined ? "the turn ended" : includeContent() ? resultText(result) : "the tool call failed";
      endSpan(tool.span, { code: "tool_error", message });
    } else {
      endSpan(tool.span);
    }
  }
}

/** `messages` as the GenAI conventions' JSON: `{ role, parts: [{ type, … }] }` each. */
function messagesJson(messages: readonly Message[]): string {
  return JSON.stringify(
    messages.map((message) => {
      if (message.role === "toolResult") {
        return {
          role: "tool",
          parts: [{ type: "tool_call_response", id: message.toolCallId, response: resultText(message) }],
        };
      }
      const blocks: unknown =
        typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
      const parts = (Array.isArray(blocks) ? blocks : []).flatMap((block: unknown): Record<string, unknown>[] => {
        const part = block as {
          type?: string;
          text?: string;
          thinking?: string;
          id?: string;
          name?: string;
          arguments?: unknown;
        };
        if (part.type === "text") return [{ type: "text", content: part.text ?? "" }];
        if (part.type === "thinking") return [{ type: "reasoning", content: part.thinking ?? "" }];
        if (part.type === "toolCall")
          return [{ type: "tool_call", id: part.id, name: part.name, arguments: part.arguments }];
        return [];
      });
      return { role: message.role, parts };
    }),
  );
}

/** The text of a tool result (`{ content: [{ type: "text", text }] }`). */
function resultText(result: unknown): string {
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return JSON.stringify(result ?? null);
  return content
    .map((block: { type?: string; text?: string }) => (block.type === "text" ? (block.text ?? "") : `[${block.type}]`))
    .join("\n");
}

/** `pi` whose `registerTool` runs each tool's `execute` in the call's `execute_tool` span (`inTool`). */
export function withToolSpans(pi: ExtensionAPI, telemetry: AgentTelemetry): ExtensionAPI {
  const registerTool: ExtensionAPI["registerTool"] = (tool) =>
    pi.registerTool({
      ...tool,
      execute: (toolCallId, ...rest) => telemetry.inTool(toolCallId, () => tool.execute(toolCallId, ...rest)),
    });
  return new Proxy(pi, {
    get: (target, key) => (key === "registerTool" ? registerTool : Reflect.get(target, key)),
  });
}
