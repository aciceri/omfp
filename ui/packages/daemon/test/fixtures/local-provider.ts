/** Local event streams for the optional installed-harness tests (DMN-1731, DMN-1732). */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Invocation } from "../../src/native/tools.ts";

export function configureCodex(home: string, cwd: string, port: number) {
  writeFileSync(
    join(home, ".codex", "config.toml"),
    `model_provider="fixture"
model="gpt-5.4"
check_for_update_on_startup=false
[analytics]
enabled=false
[feedback]
enabled=false
[model_providers.fixture]
name="Loopback"
base_url="http://127.0.0.1:${port}/v1"
wire_api="responses"
request_max_retries=0
stream_max_retries=0
[projects."${cwd}"]
trust_level="trusted"
`,
  );
}

export function claudeEnvironment(port: number) {
  return Object.freeze({
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    ANTHROPIC_API_KEY: "local-fixture",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_SIMPLE: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
  });
}

export function codexReply(n: number, tool?: Invocation) {
  const item = tool
    ? {
        id: `fc_${n}`,
        type: "function_call",
        namespace: "mcp__omfp",
        name: tool.name,
        call_id: `call_${n}`,
        arguments: JSON.stringify(tool.name === "omfp_catalog" ? {} : tool.input),
        status: "completed",
      }
    : {
        id: `msg_${n}`,
        type: "message",
        role: "assistant",
        phase: "final_answer",
        status: "completed",
        content: [{ type: "output_text", text: `local answer ${n}`, annotations: [] }],
      };
  const envelope = { id: `resp_${n}`, object: "response", model: "gpt-5.4", created_at: 1 };
  const series = [
    { type: "response.created", response: { ...envelope, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    ...(tool
      ? []
      : [
          {
            type: "response.output_text.delta",
            output_index: 0,
            content_index: 0,
            item_id: item.id,
            delta: `local answer ${n}`,
          },
        ]),
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        ...envelope,
        status: "completed",
        output: [item],
        usage: { input_tokens: 2, output_tokens: 2, total_tokens: 4 },
      },
    },
  ];
  return new Response(
    series.map((e, i) => `event: ${e.type}\ndata: ${JSON.stringify({ ...e, sequence_number: i })}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } },
  );
}

type Edit = {
  readonly name: "Edit";
  readonly input: { readonly file_path: string; readonly old_string: string; readonly new_string: string };
};
export function claudeReply(n: number, tool?: Invocation | Edit) {
  const usage = { input_tokens: 2, output_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const series = [
    {
      type: "message_start",
      message: {
        id: `msg_${n}`,
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        stop_reason: null,
        stop_sequence: null,
        content: [],
        usage,
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: tool
        ? {
            type: "tool_use",
            id: `toolu_${n}`,
            name: tool.name === "Edit" ? tool.name : `mcp__omfp__${tool.name}`,
            input: {},
          }
        : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: tool
        ? { type: "input_json_delta", partial_json: JSON.stringify(tool.name === "omfp_catalog" ? {} : tool.input) }
        : { type: "text_delta", text: `local answer ${n}` },
    },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage },
    { type: "message_stop" },
  ];
  return new Response(series.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}
