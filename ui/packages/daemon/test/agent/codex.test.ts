// Cross the real app-server stdio boundary with scripted turns and no user credentials (DMN-1731).
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { activity, type ThreadEvent } from "@omfp/core";
import { profileEnvironment } from "../../src/native/account.ts";
import { openCodex } from "../../src/native/codex.ts";
import { NativeConversation } from "../../src/native/conversation.ts";
import { Signals } from "../workspace/harness.ts";

async function setup(full = false, resume?: string, variant = "normal", login = "approved@example.invalid") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codex-thread-")));
  const events: ThreadEvent[] = [];
  const settled = new Signals<boolean>();
  const requests = new Signals<string>();
  function send(event: ThreadEvent) {
    events.push(event);
    const item = activity(event);
    if (item?.type === "agent_settled") settled.push(item.aborted);
    if (event.kind === "interaction") requests.push(event.request.id);
  }
  try {
    const session = await openCodex(
      {
        command: [process.execPath, fileURLToPath(new URL("../fixtures/codex-peer.ts", import.meta.url)), variant],
        cwd: root,
        login,
        env: profileEnvironment("codex", { home: root }),
        access: full ? "full" : "supervised",
      },
      resume,
      send,
    );
    const agent = new NativeConversation(session, send);
    return {
      agent,
      events,
      settled,
      requests,
      session,
      async close() {
        await session.close();
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

// spec: DMN-1731
test("Codex keeps the native thread on resume, filters old turns and duplicates, streams and interrupts the matching turn", async () => {
  const { agent, events, settled, session, close } = await setup(true);
  const say = (text: string) => agent.say({ text, when: "alone" });
  try {
    expect(session.id).toBe("thread-native");
    await expect(say("refuse")).rejects.toMatchObject({ code: "omp_error" });
    expect(events).toHaveLength(0);
    await say("one");
    expect(await settled.next()).toBe(false);
    const updates = events.map(activity);
    expect(updates.filter((e) => e?.type === "tool_execution_end")).toHaveLength(1);
    expect(updates.filter((e) => e?.type === "message_update")).toHaveLength(1);
    expect(
      updates.filter((e) => e?.type === "message_end").map((e) => e?.type === "message_end" && e.message.role),
    ).toEqual(["user", "assistant", "toolResult", "assistant"]);
    expect(JSON.stringify(events)).not.toContain("cross-thread");
    await say("hang");
    await agent.say({ text: "steer", when: "into-turn" });
    await agent.stop(null);
    expect(await settled.next()).toBe(true);
    expect(JSON.stringify(events)).toContain("interrupted");
    await say("failed");
    await settled.next();
    expect(JSON.stringify(events)).not.toContain("sensitive diagnostic");
  } finally {
    await close();
  }
  const again = await setup(true, session.id);
  try {
    expect(again.session.id).toBe(session.id);
  } finally {
    await again.close();
  }
  await expect(setup(true, session.id, "normal", "another@example.invalid")).rejects.toMatchObject({
    code: "unauthorized",
  });
  await expect(setup(true, session.id, "wrong")).rejects.toMatchObject({ code: "conflict" });
  await expect(setup(true, undefined, "downgrade")).rejects.toMatchObject({ code: "unsupported" });
});

// spec: DMN-1731
test("supervised approvals belong to one interaction and full mode never waits for a routine command", async () => {
  for (const full of [false, true]) {
    const { agent, events, requests, settled, close } = await setup(full);
    try {
      await agent.say({ text: "approve", when: "alone" });
      if (!full) {
        const interactionId = await requests.next();
        const answer = {
          interactionId,
          response: { confirmed: false },
          resolution: { client: "window", by: "client" as const },
        };
        await agent.answer(answer);
        await expect(agent.answer(answer)).rejects.toMatchObject({ code: "already_resolved" });
      }
      await settled.next();
      expect(requests.pending).toBe(0);
      expect(JSON.stringify(events)).toContain(full ? "accept" : "decline");
    } finally {
      await close();
    }
  }
});

// spec: DMN-1731
test("a native process loss settles once and cannot dispatch to a replacement or leak provider diagnostics", async () => {
  const { agent, events, settled, close } = await setup();
  try {
    await agent.say({ text: "lost", when: "alone" });
    await settled.next();
    expect(settled.pending).toBe(0);
    expect(JSON.stringify(events)).toContain("may have run");
    await expect(agent.say({ text: "retry", when: "alone" })).rejects.toMatchObject({ details: { effect: "unknown" } });
  } finally {
    await close();
  }
});
