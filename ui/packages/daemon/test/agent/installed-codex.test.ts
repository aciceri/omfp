// Optional installed-binary contract test (DMN-1731). A fresh home, loopback provider, no real model or account.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activity, type ThreadEvent } from "@omfp/core";
import { profileEnvironment } from "../../src/native/account.ts";
import { openBridge } from "../../src/native/bridge.ts";
import { openCodex } from "../../src/native/codex.ts";
import { NativeConversation } from "../../src/native/conversation.ts";
import { codexReply, configureCodex } from "../fixtures/local-provider.ts";

const binary = process.env.OMFP_TEST_CODEX;

// spec: DMN-1731
test.skipIf(!binary)(
  "installed app-server against loopback persists the original native ID across processes",
  async () => {
    if (!binary) throw new Error("Missing OMFP_TEST_CODEX");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "omfp-local-codex-")));
    const home = join(root, "home");
    const cwd = join(root, "work");
    mkdirSync(cwd);
    mkdirSync(join(home, ".codex"), { recursive: true });
    let calls = 0;
    let resumed = false,
      issued = false,
      received = false;
    const pending = Promise.withResolvers<void>();
    const provider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method === "POST" && new URL(req.url).pathname === "/v1/responses") {
          const body = await req.text();
          if (body.includes("local message 2") && !issued) {
            issued = true;
            return codexReply(22, { name: "omfp_catalog" });
          }
          if (issued && body.includes("omfp-live-catalog")) received = true;
          calls++;
          if (calls === 2) resumed = body.includes("local answer 1") && body.includes("local message 1");
          if (calls === 3) {
            pending.resolve();
            return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
          }
          return codexReply(calls);
        }
        return new Response("No such local fixture", { status: 404 });
      },
    });
    try {
      if (!provider.port) throw new Error("The test model needs a loopback port.");
      configureCodex(home, cwd, provider.port);
      let id: string | undefined;
      for (const n of [1, 2, 3]) {
        const events: ThreadEvent[] = [];
        const settled = Promise.withResolvers<void>();
        function emit(e: ThreadEvent) {
          events.push(e);
          if (activity(e)?.type === "agent_settled") settled.resolve();
        }
        const bridge = openBridge(async (tool) => (tool.name === "omfp_catalog" ? "omfp-live-catalog" : "unexpected"));
        const session = await openCodex(
          { cwd, env: profileEnvironment("codex", { home }), command: [binary], bridge: bridge.config, access: "full" },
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
          if (n === 3) {
            await pending.promise;
            await conversation.stop(null);
            expect(events.map(activity).filter((e) => e?.type === "agent_settled")).toEqual([
              { type: "agent_settled", aborted: true },
            ]);
            continue;
          }
          await settled.promise;
          if (n === 2) {
            expect(resumed).toBe(true);
            expect(received).toBe(true);
            const cards = events
              .map(activity)
              .flatMap((e) => (e?.type === "message_end" && e.message.role === "toolResult" ? [e.message] : []));
            expect(cards).toMatchObject([{ toolName: "codex.omfp_catalog", isError: false }]);
            expect(JSON.stringify(cards)).not.toContain("omfp-live-catalog");
          }
          expect(calls).toBe(n);
          const replies = events
            .map(activity)
            .flatMap((e) => (e?.type === "message_end" && e.message.role === "assistant" ? [e.message] : []));
          expect(replies.slice(-1)).toMatchObject([{ content: [{ type: "text", text: `local answer ${n}` }] }]);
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
