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
import { claudeEnvironment, claudeReply } from "../fixtures/local-provider.ts";

const binary = process.env.OMFP_TEST_CLAUDE;
const sdk = process.env.OMFP_TEST_CLAUDE_SDK;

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
            return claudeReply(22, { name: "omfp_catalog" });
          }
          if (issued && body.includes("omfp-live-catalog")) received = true;
          if (!body.includes("local message")) return new Response("No background model requests", { status: 400 });
          if (body.includes("local message 2"))
            resumed = body.includes("local message 1") && body.includes("local answer 1");
          return claudeReply(++calls);
        }
        return new Response("No such local fixture", { status: 404 });
      },
    });
    try {
      if (!provider.port) throw new Error("The test model needs a loopback port.");
      const env = { ...profileEnvironment("claude", { home }), ...claudeEnvironment(provider.port) };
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
