/** Installed-agent contract tests use fresh homes and loopback models (DMN-1731, DMN-1732, DMN-1733). */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activity, isObject, type ThreadEvent } from "@omfp/core";
import { type NativeOptions, profileEnvironment } from "../../src/native/account.ts";
import { openBridge } from "../../src/native/bridge.ts";
import { openClaude } from "../../src/native/claude.ts";
import { openCodex } from "../../src/native/codex.ts";
import { NativeConversation } from "../../src/native/conversation.ts";
import { claudeEnvironment, claudeReply, codexReply, configureCodex } from "../fixtures/local-provider.ts";
import { within } from "../kernel/support.ts";

const sdk = process.env.OMFP_TEST_CLAUDE_SDK;
// spec: DMN-1731, DMN-1733
test.skipIf(!process.env.OMFP_TEST_CODEX)(
  "installed Codex refuses an unverified login and preserves context across a tool call and a stop",
  () => exercise("codex"),
  60000,
);

// spec: DMN-1732, DMN-1733
test.skipIf(!process.env.OMFP_TEST_CLAUDE || !sdk)(
  "installed Claude refuses an unverified login and preserves context across a tool call and a stop",
  () => exercise("claude"),
  60000,
);

// spec: DMN-1732
test.skipIf(!process.env.OMFP_TEST_CLAUDE || !sdk)(
  "installed Claude edits unattended only in full mode and honors a configured denial",
  async () => {
    if (!sdk) throw new Error("The native edit test needs the Claude Agent SDK.");
    for (const mode of ["full", "deny", "confirm", "refuse"] as const) {
      const supervised = mode === "confirm" || mode === "refuse";
      let requests = 0;
      const editResults: ("ok" | "error" | "invalid")[] = [];
      await using fixture = installed("claude", (body, cwd) => {
        if (++requests === 1)
          return claudeReply(1, {
            name: "Edit",
            input: { file_path: join(cwd, "note.txt"), old_string: "", new_string: "result" },
          });
        // Match the exact edit in the message sent back to the model. The tool schema also names its results.
        const request: unknown = JSON.parse(body);
        const last: unknown =
          isObject(request) && Array.isArray(request.messages) ? request.messages.at(-1) : undefined;
        if (isObject(last) && Array.isArray(last.content)) {
          for (const item of last.content) {
            if (!isObject(item) || item.type !== "tool_result" || item.tool_use_id !== "toolu_1") continue;
            const failed = item.is_error;
            editResults.push(failed === undefined || failed === false ? "ok" : failed === true ? "error" : "invalid");
          }
        }
        return claudeReply(requests);
      });
      if (mode === "deny")
        writeFileSync(
          join(fixture.home, ".claude", "settings.json"),
          JSON.stringify({ permissions: { deny: ["Edit"] } }),
        );
      const options = fixture.options(supervised ? "supervised" : "full");
      const file = join(options.cwd, "note.txt");
      const asked = Promise.withResolvers<string>();
      const settled = Promise.withResolvers<void>();
      let questions = 0;
      function emit(event: ThreadEvent) {
        if (event.kind === "interaction") {
          questions++;
          asked.resolve(event.request.id);
        }
        if (activity(event)?.type === "agent_settled") settled.resolve();
      }
      const session = await openClaude({ ...options, sdk, model: "claude-sonnet-4-6" }, undefined, emit);
      try {
        const agent = new NativeConversation(session, emit);
        await agent.say({ text: "local message: write the note", when: "alone" });
        const id = await within(
          "Claude's decision to edit or ask",
          Promise.race([asked.promise, settled.promise]),
          undefined,
          12000,
        );
        if (typeof id === "string") {
          expect(existsSync(file)).toBe(false);
          const answer = {
            interactionId: id,
            response: { confirmed: mode === "confirm" },
            resolution: { client: "window", by: "client" as const },
          };
          await agent.answer(answer);
          await expect(agent.answer(answer)).rejects.toMatchObject({ code: "already_resolved" });
          await within("the native edit result", settled.promise, undefined, 12000);
        }
        expect(questions, mode).toBe(supervised ? 1 : 0);
        expect(requests, mode).toBe(2);
        const approved = mode === "full" || mode === "confirm";
        expect(editResults, mode).toEqual([approved ? "ok" : "error"]);
        if (approved) expect(readFileSync(file, "utf8")).toBe("result");
        else expect(existsSync(file), mode).toBe(false);
      } finally {
        await session.close();
      }
    }
  },
  120000,
);

/** Keep the model on loopback. Each installation owns a fresh configuration and project. */
function installed(kind: "codex" | "claude", respond: (body: string, cwd: string) => Response) {
  const codex = kind === "codex";
  const binary = codex ? process.env.OMFP_TEST_CODEX : process.env.OMFP_TEST_CLAUDE;
  if (!binary) throw new Error("Missing test executable");
  const root = realpathSync(mkdtempSync(join(tmpdir(), `omfp-local-${kind}-`)));
  const home = join(root, "home");
  const cwd = join(root, "work");
  const path = codex ? "/v1/responses" : "/v1/messages";
  try {
    mkdirSync(cwd);
    mkdirSync(join(home, `.${kind}`), { recursive: true });
    const provider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method !== "POST" || new URL(req.url).pathname !== path)
          return new Response("No such local fixture", { status: 404 });
        const body = await req.text();
        if (!body.includes("local message")) return new Response("No background model requests", { status: 400 });
        return respond(body, cwd);
      },
    });
    return Object.freeze({
      home,
      options(access: NativeOptions["access"]): NativeOptions {
        if (!provider.port) throw new Error("The test model needs a loopback port.");
        if (codex) configureCodex(home, cwd, provider.port);
        const env = Object.freeze({
          ...profileEnvironment(kind, { home }),
          ...(!codex && claudeEnvironment(provider.port)),
        });
        return Object.freeze({ cwd, env, command: Object.freeze([binary]), access });
      },
      async [Symbol.asyncDispose]() {
        try {
          await provider.stop(true);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    });
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

async function exercise(kind: "codex" | "claude") {
  const codex = kind === "codex";
  const reply = codex ? codexReply : claudeReply;
  const toolName = codex ? "codex.omfp_catalog" : "claude.mcp__omfp__omfp_catalog";
  let calls = 0;
  let afterStop = false;
  let resumed = false,
    issued = false,
    received = false;
  const pending = Promise.withResolvers<void>();
  await using fixture = installed(kind, (body) => {
    if (body.includes("local message 2") && !issued) {
      issued = true;
      return reply(22, { name: "omfp_catalog" });
    }
    if (issued && body.includes("omfp-live-catalog")) received = true;
    calls++;
    if (calls === 2) resumed = body.includes("local answer 1") && body.includes("local message 1");
    if (calls === 4)
      afterStop =
        body.includes("local message 4") && body.includes("local answer 2") && !body.includes("returned-draft");
    if (calls === 3) {
      pending.resolve();
      return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
    }
    return reply(calls);
  });
  const options = fixture.options("full");
  const refused: ThreadEvent[] = [];
  let id: string | undefined;
  function open(config: NativeOptions, emit: (e: ThreadEvent) => void) {
    if (codex) return openCodex(config, id, emit);
    if (!sdk) throw new Error("Missing test SDK");
    return openClaude({ ...config, sdk, model: "claude-sonnet-4-6" }, id, emit);
  }

  // Neither endpoint reports a subscription. An installed SDK must refuse this checked profile.
  const denial = await open({ ...options, login: "unavailable@example.invalid" }, (e) => refused.push(e)).then(
    async (session) => {
      await session.close();
    },
    (error: unknown) => error,
  );
  expect(denial).toMatchObject({ code: "unauthorized", message: expect.stringContaining("sign-in") });
  expect(refused).toHaveLength(0);
  expect(calls).toBe(0);
  for (const n of [1, 2, 3, 4]) {
    const events: ThreadEvent[] = [];
    const settled = Promise.withResolvers<void>();
    function emit(e: ThreadEvent) {
      events.push(e);
      if (activity(e)?.type === "agent_settled") settled.resolve();
    }
    const bridge = openBridge(async (tool) => (tool.name === "omfp_catalog" ? "omfp-live-catalog" : "unexpected"));
    let session: Awaited<ReturnType<typeof open>> | undefined;
    try {
      session = await open({ ...options, bridge: bridge.config }, emit);
      await bridge.ready();
      bridge.enter(new AbortController().signal);
      if (id !== undefined) expect(session.id).toBe(id);
      id = session.id;
      const conversation = new NativeConversation(session, emit);
      await conversation.say({ text: `local message ${n}`, when: "alone" });
      if (n === 3) {
        await pending.promise;
        await conversation.say({ text: "returned-draft", when: "after" });
        expect(await conversation.stop(null)).toEqual({ soon: [], after: [{ text: "returned-draft" }] });
        expect(events.map(activity).filter((e) => e?.type === "agent_settled")).toEqual([
          { type: "agent_settled", aborted: true },
        ]);
        expect(calls).toBe(3);
        continue;
      }
      await settled.promise;
      expect(calls).toBe(n);
      const messages = events.map(activity).flatMap((e) => (e?.type === "message_end" ? [e.message] : []));
      const answers = messages.filter((m) => m.role === "assistant");
      expect(answers.slice(-1)).toMatchObject([{ content: [{ type: "text", text: `local answer ${n}` }] }]);
      if (n === 4) expect(afterStop).toBe(true);
      if (n === 2) {
        expect(resumed).toBe(true);
        expect(received).toBe(true);
        const cards = messages.filter((m) => m.role === "toolResult");
        expect(cards).toMatchObject([{ toolName, isError: false }]);
        expect(JSON.stringify(cards)).not.toContain("omfp-live-catalog");
      }
    } finally {
      try {
        await session?.close();
      } finally {
        await bridge.close();
      }
    }
  }
}
