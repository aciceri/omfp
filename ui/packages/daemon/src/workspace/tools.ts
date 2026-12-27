/**
 * Agent tools of init files and evals (`ctx.agents.tool`): what a declaration takes, the names it may not take, and
 * the runs of the declared tools. A thread's host offers every tool its workspace declares to its model and runs a
 * call through the kernel (`workspace.tool_run`): the run answers the call once it ends, its partial results come
 * before as notices, and it ends early when cancelled (`workspace.tool_cancel`, the agent's call aborted) or when its
 * tool is disposed, by aborting its signal. An aborted run fails at once; whatever its code does afterwards is ignored.
 */

import { isObject } from "@omfp/core";
import type { Static, TSchema } from "typebox";
import { Check } from "typebox/value";
import type { DeclaredTool, ToolCall, ToolCancel, ToolContent, ToolResult, ToolRun, ToolUpdate } from "../contracts.ts";
import { RpcFailure } from "../rpc.ts";
import { CancellableRuns } from "./cancellable-runs.ts";
import { describeError } from "./errors.ts";
import type { Declarations } from "./registry.ts";

/** What an agent tool's `run` receives besides its arguments. */
export interface ToolRunCall {
  /** The thread whose agent called the tool. */
  threadId: string;
  /** pi's id of the call. */
  toolCallId: string;
  /** Aborted when the agent's call is cancelled (the user stopped the turn) or the tool is disposed. */
  signal: AbortSignal;
  /** Sends a partial result the windows show while the tool runs (pi's `onUpdate`). */
  update(partial: ToolResult): void;
}

/**
 * What `ctx.agents.tool` takes: the tool's name (letters, digits, `_` and `-`), its label in the windows, the
 * description and the arguments' JSON Schema the model reads (TypeBox's `Type.Object(…)` is one), whether it changes
 * nothing (`readOnly`: no approval asked), and the code that runs it in the workspace host. `run` answers pi's tool
 * result, `{ content: [{ type: "text", text } | { type: "image", data, mimeType }], details? }`, or throws: the
 * error's message is the result the model reads.
 */
export interface AgentToolDefinition<T extends TSchema = TSchema> {
  name: string;
  label?: string;
  description: string;
  parameters: T;
  readOnly?: boolean | ((args: Static<T>) => boolean);
  run(args: Static<T>, call: ToolRunCall): ToolResult | Promise<ToolResult>;
}

/** A declared tool: what threads read of it, its code, and the controllers of its running runs. */
export interface AgentTool {
  declared: DeclaredTool;
  run: (args: unknown, call: ToolRunCall) => ToolResult | Promise<ToolResult>;
  /** Tells for each call whether it changes nothing (`readOnly` given as a function). */
  readOnly: ((args: unknown) => boolean) | undefined;
  runs: Set<AbortController>;
}

/**
 * The tools every thread already has: pi's own, omfp's thread features' (`pi/features`) and pi's `codemode`. MCP tools
 * are `mcp__<server>__<tool>`. A declared tool takes none of these names.
 */
export const BUILTIN_TOOLS: Readonly<Record<string, true>> = {
  read: true,
  bash: true,
  powershell: true,
  edit: true,
  write: true,
  grep: true,
  find: true,
  ls: true,
  codemode: true,
  omfp_eval: true,
  omfp_call: true,
  palette_list: true,
  palette_edit: true,
  overlay_inspect: true,
  overlay_preview: true,
  overlay_edit: true,
  omfp_thread_wait: true,
  omfp_card: true,
  ask: true,
  task: true,
  task_wait: true,
  job_start: true,
  job_progress: true,
  job_wait: true,
  todo: true,
  web_search: true,
  ast_grep: true,
  ast_edit: true,
};

/** A tool name the model providers accept. */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** Checks `definition` and answers its declared part; throws a `TypeError` naming what is wrong. */
export function checkTool<T extends TSchema>(definition: AgentToolDefinition<T>) {
  const name = typeof definition?.name === "string" ? definition.name : "";
  const label = `agents.tool(${name})`;
  if (!TOOL_NAME.test(name)) {
    throw new TypeError(`agents.tool(${String(definition?.name)}): the name must be 1–64 letters, digits, _ or -`);
  }
  if (Object.hasOwn(BUILTIN_TOOLS, name) || name.startsWith("mcp__")) {
    throw new TypeError(`${label}: \`${name}\` is a built-in tool's name`);
  }
  if (typeof definition.description !== "string" || definition.description === "") {
    throw new TypeError(`${label}: expected a description`);
  }
  if (definition.label !== undefined && typeof definition.label !== "string") {
    throw new TypeError(`${label}: the label is not a string`);
  }
  const readOnly = definition.readOnly;
  if (readOnly !== undefined && typeof readOnly !== "boolean" && typeof readOnly !== "function") {
    throw new TypeError(`${label}: readOnly is neither a boolean nor a function`);
  }
  if (typeof definition.run !== "function") throw new TypeError(`${label}: run is not a function`);
  let parameters: T;
  try {
    parameters = structuredClone(definition.parameters);
  } catch (error) {
    throw new TypeError(`${label}: the parameters are not plain data (${describeError(error)})`);
  }
  if (!isObject(parameters)) {
    throw new TypeError(`${label}: the parameters must be a JSON Schema object`);
  }
  return {
    name,
    label: definition.label ?? name,
    description: definition.description,
    parameters,
    readOnly: typeof readOnly === "function" ? "per-call" : (readOnly ?? false),
  } satisfies DeclaredTool;
}

export function declaredTool<T extends TSchema>(definition: AgentToolDefinition<T>): AgentTool {
  const declared = checkTool(definition);
  const { run, readOnly } = definition;
  function checked(args: unknown) {
    if (Check(declared.parameters, args)) return args;
    throw new RpcFailure(
      "bad_request",
      `The arguments for ${declared.name} do not match its schema. Nothing ran. Check the current tool catalog.`,
    );
  }
  return {
    declared,
    run: (args, call) => run(checked(args), call),
    readOnly: typeof readOnly === "function" ? (args) => readOnly(checked(args)) : undefined,
    runs: new Set(),
  };
}

/**
 * Whether `call` of a declared tool changes nothing, by its `readOnly` function; `false` without one, or when it
 * throws or answers anything but `true` (the call then asks as any other).
 */
export function readOnlyCall(declarations: Declarations, { tool, args }: ToolCall): boolean {
  const readOnly = declarations.tools.get(tool)?.value.readOnly;
  try {
    return readOnly?.(args) === true;
  } catch {
    return false;
  }
}

/** `value` as a tool result, or why it is none. */
function toolResult(value: unknown): ToolResult | string {
  if (typeof value !== "object" || value === null || !("content" in value) || !Array.isArray(value.content)) {
    return "expected { content: [...], details? }";
  }
  for (const block of value.content as unknown[]) {
    if (!isContent(block)) return `${Bun.inspect(block)} is no text or image block`;
  }
  const result: ToolResult = { content: value.content as ToolContent[] };
  if ("details" in value && value.details !== undefined) result.details = value.details;
  try {
    return structuredClone(result);
  } catch (error) {
    return `not plain data (${describeError(error)})`;
  }
}

function isContent(block: unknown): block is ToolContent {
  if (typeof block !== "object" || block === null || !("type" in block)) return false;
  if (block.type === "text") return "text" in block && typeof block.text === "string";
  return (
    block.type === "image" &&
    "data" in block &&
    typeof block.data === "string" &&
    "mimeType" in block &&
    typeof block.mimeType === "string"
  );
}

/** The runs of declared tools. */
export class ToolRuns {
  private readonly runs = new CancellableRuns("run");

  constructor(
    private readonly declarations: Declarations,
    private readonly updated: (update: ToolUpdate) => void,
  ) {}

  /** Runs tool `name` as run `runId`; resolves with its result. */
  async run({ runId, name, threadId, toolCallId, args, activation }: ToolRun): Promise<ToolResult> {
    const current = () => {
      if (activation !== undefined && activation !== this.declarations.activation)
        throw new RpcFailure(
          "conflict",
          "The workspace tools or hooks changed. Nothing ran. Read the catalog again and choose the current tool.",
        );
    };
    current();
    const tool = this.declarations.tools.get(name)?.value;
    if (tool === undefined) throw new RpcFailure("not_found", `no agent tool ${name}`);
    return this.runs.run(
      runId,
      tool.runs,
      (early) => (early ? `${name} was cancelled before it ran` : `${name} was cancelled`),
      (signal) => {
        const update = (partial: ToolResult) => {
          if (signal.aborted) return;
          const checked = toolResult(partial);
          if (typeof checked === "string") throw new TypeError(`${name}: update(): ${checked}`);
          this.updated({ runId, partial: checked });
        };
        return Promise.resolve()
          .then(() => {
            current();
            if (signal.aborted)
              throw new RpcFailure("aborted", "The tool was cancelled before it ran. No work started.");
            return tool.run(args, { threadId, toolCallId, signal, update });
          })
          .then(
            (value) => {
              const result = toolResult(value);
              if (typeof result === "string") throw new RpcFailure("tool_failed", `${name} answered: ${result}`);
              return result;
            },
            (error: unknown) => {
              if (error instanceof RpcFailure) throw error;
              throw new RpcFailure("tool_failed", describeError(error));
            },
          );
      },
    );
  }

  /** Aborts run `runId`; a run that has not started yet is aborted when it does. */
  cancel({ runId }: ToolCancel): null {
    this.runs.cancel(runId);
    return null;
  }
}
