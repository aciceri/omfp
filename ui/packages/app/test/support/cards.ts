/** The tool cards of recorded fixtures (UI-051): after the whole fixture, or just before a call's end (streaming). */

import type { JsonObject, ThreadState, ToolRun } from "@omfp/core";
import { type ToolCard, toolCard } from "../../src/vm/tool.ts";
import { items, rowContent } from "../../src/vm/transcript.ts";
import { type FixtureName, fixture, fixtureUntil, isToolEnd } from "../widgets/chat/fixtures.ts";

/** Every tool card of the transcript's rows of `state`, in order, those of read groups (UI-765) included. */
export function cards(state: ThreadState): ToolCard[] {
  return items(state).flatMap((item) => {
    const content = rowContent(state, item);
    return content?.type === "message"
      ? content.view.blocks.flatMap((block) =>
          block.type === "tool" ? [block.card] : block.type === "readGroup" ? block.cards : [],
        )
      : [];
  });
}

function find(state: ThreadState, id: string, where: string): ToolCard {
  const found = cards(state).find((candidate) => candidate.toolCallId === id);
  if (found === undefined) {
    throw new Error(`no card ${id} ${where}`);
  }
  return found;
}

/** The card of call `id` after the whole fixture. */
export function card(name: FixtureName, id: string): ToolCard {
  return find(fixture(name), id, `in ${name}`);
}

/** The card of call `id` just before its `tool_execution_end`. */
export function streaming(name: FixtureName, id: string): ToolCard {
  return find(fixtureUntil(name, isToolEnd(id)), id, `before its end in ${name}`);
}

/**
 * The card of a call omp 18.x ran as an `xd://` device (`tools/xdev.ts`), built by hand since no 19.4 fixture has one:
 * a `write` of the JSON arguments to `xd://<tool>` whose result's text is the answer and whose `details.xdev` echo the
 * arguments and carry the tool's own details.
 */
export function deviceCard(tool: string, args: JsonObject, answer: string, inner: JsonObject): ToolCard {
  const run: ToolRun = {
    tool_call_id: "call_device",
    tool_name: "write",
    args: { path: `xd://${tool}`, content: JSON.stringify(args) },
    intent: null,
    status: "succeeded",
    partial_result: null,
    preview: null,
    result: {
      content: [{ type: "text", text: answer }],
      details: { xdev: { tool, mode: "execute", args, inner } },
    },
    background: null,
  };
  return toolCard("call_device", undefined, run, undefined, undefined);
}

/** The card of an `omfp_card` call with `wait` whose tool reports that it waits, still running or `ended` since. */
export function waitingCard(args: JsonObject, id: string, ended?: { error: string }): ToolCard {
  const waiting = { content: [{ type: "text", text: '{"status":"waiting"}' }], details: { status: "waiting" } };
  const run: ToolRun = {
    tool_call_id: id,
    tool_name: "omfp_card",
    args: { ...args, wait: true },
    intent: null,
    status: ended === undefined ? "running" : "failed",
    partial_result: waiting,
    preview: null,
    result: ended === undefined ? null : { content: [{ type: "text", text: ended.error }] },
    background: null,
  };
  return toolCard(id, undefined, run, undefined, undefined);
}

/**
 * The card of an `omfp_card` call (AGT-096) built by hand: its arguments, its run's status and, once it ended, the text
 * of its result (`{"status":"shown"}`, omp's error).
 */
export function omfpCard(args: JsonObject, status: ToolRun["status"], answer?: string, id = "call_card"): ToolCard {
  const run: ToolRun = {
    tool_call_id: id,
    tool_name: "omfp_card",
    args,
    intent: null,
    status,
    partial_result: null,
    preview: null,
    result: answer === undefined ? null : { content: [{ type: "text", text: answer }] },
    background: null,
  };
  return toolCard(id, undefined, run, undefined, undefined);
}

/**
 * The card of a call of tool `name` whose arguments the model is still writing (UI-054): omp's block carries `{}` as
 * its `arguments` beside the text so far, `partialArgs`, and no run started yet.
 */
export function composingCard(name: string, partialArgs: string, id = "call_composing"): ToolCard {
  return toolCard(id, { type: "toolCall", id, name, arguments: {}, partialArgs }, undefined, undefined, undefined);
}
