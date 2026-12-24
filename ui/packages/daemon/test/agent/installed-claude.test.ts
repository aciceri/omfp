// Optional installed Agent SDK and Claude CLI contract test (DMN-1732). Isolated profile, scripted HTTP only.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activity, type ThreadEvent } from "@omfp/core";
import { profileEnvironment } from "../../src/native/account.ts";
import { openBridge } from "../../src/native/bridge.ts";
import { openClaude } from "../../src/native/claude.ts";
import { NativeConversation } from "../../src/native/conversation.ts";

const binary = process.env.OMFP_TEST_CLAUDE;
const sdk = process.env.OMFP_TEST_CLAUDE_SDK;
function response(n: number, tool = false) {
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
        ? { type: "tool_use", id: "toolu_1", name: "mcp__omfp__omfp_catalog", input: {} }
        : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: tool
        ? { type: "input_json_delta", partial_json: "{}" }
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

// spec: DMN-1732
test.skipIf(!binary || !sdk)(
  "installed Claude SDK and CLI resume a native conversation using a loopback model",
  async () => {
    if (!binary || !sdk) throw new Error("Missing test installation");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "omfp-local-claude-")));
    const home = join(root, "home");
    const cwd = join(root, "work");
    mkdirSync(cwd);
    mkdirSync(join(home, ".claude"), { recursive: true });
    let calls = 0;
    let resumed = false,
      issued = false,
      received = false;
    const provider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method === "POST" && new URL(req.url).pathname === "/v1/messages") {
          const body = await req.text();
          if (body.includes("local message 2") && !issued) {
            issued = true;
            return response(22, true);
          }
          if (issued && body.includes("omfp-live-catalog")) received = true;
          if (!body.includes("local message")) return new Response("No background model requests", { status: 400 });
          if (body.includes("local message 2"))
            resumed = body.includes("local message 1") && body.includes("local answer 1");
          return response(++calls);
        }
        return new Response("No such local fixture", { status: 404 });
      },
    });
    try {
      const env = {
        ...profileEnvironment("claude", { home }),
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${provider.port}`,
        ANTHROPIC_API_KEY: "local-fixture",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_SIMPLE: "1",
        DISABLE_AUTOUPDATER: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
      };
      let id: string | undefined;
      for (const n of [1, 2]) {
        const events: ThreadEvent[] = [];
        const settled = Promise.withResolvers<void>();
        function emit(e: ThreadEvent) {
          events.push(e);
          if (activity(e)?.type === "agent_settled") settled.resolve();
        }
        const bridge = openBridge(async (tool) => (tool.name === "omfp_catalog" ? "omfp-live-catalog" : "unexpected"));
        const session = await openClaude(
          { cwd, env, command: [binary], sdk, bridge: bridge.config, access: "full", model: "claude-sonnet-4-6" },
          id,
          emit,
        );
        try {
          await bridge.ready(3500);
          bridge.enter(new AbortController().signal);
          if (id !== undefined) expect(session.id).toBe(id);
          id = session.id;
          const conversation = new NativeConversation(session, emit);
          await conversation.say({ text: `local message ${n}`, when: "alone" });
          await settled.promise;
          expect(calls).toBe(n);
          const replies = events
            .map(activity)
            .flatMap((e) => (e?.type === "message_end" && e.message.role === "assistant" ? [e.message] : []));
          expect(replies.slice(-1)).toMatchObject([{ content: [{ type: "text", text: `local answer ${n}` }] }]);
          if (n === 2) {
            expect(resumed).toBe(true);
            expect(received).toBe(true);
            const cards = events
              .map(activity)
              .flatMap((e) => (e?.type === "message_end" && e.message.role === "toolResult" ? [e.message] : []));
            expect(cards).toMatchObject([{ toolName: "claude.mcp__omfp__omfp_catalog", isError: false }]);
            expect(JSON.stringify(cards)).not.toContain("omfp-live-catalog");
          }
        } finally {
          await session.close();
          await bridge.close();
        }
      }
    } finally {
      await provider.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);
