// Independent native Claude Code threads and their permission callback (DMN-1732).
import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { activity, type ThreadEvent } from "@omfp/core";
import { openClaude } from "../../src/native/claude.ts";
import { NativeConversation } from "../../src/native/conversation.ts";
import { Signals } from "../workspace/harness.ts";

async function setup(access: "full" | "supervised", resume?: string, model = "ok", login = "approved@example.invalid") {
  const events: ThreadEvent[] = [];
  const settled = new Signals<boolean>();
  const pending = new Signals<string>();
  const emit = (event: ThreadEvent) => {
    events.push(event);
    const step = activity(event);
    if (step?.type === "agent_settled") settled.push(step.aborted);
    if (event.kind === "interaction") pending.push(event.request.id);
  };
  const session = await openClaude(
    {
      cwd: "/workspace",
      command: ["unused"],
      sdk: fileURLToPath(new URL("../fixtures/claude-sdk.ts", import.meta.url)),
      env: {},
      access,
      model,
      login,
    },
    resume,
    emit,
  );
  return { agent: new NativeConversation(session, emit), events, session, pending, settled };
}

// spec: DMN-1732
test("the Agent SDK starts and resumes a native UUID and cancels an active turn without Pi", async () => {
  const first = await setup("full");
  try {
    await first.agent.say({ when: "alone", text: "open" });
    expect(await first.settled.next()).toBe(false);
    expect(JSON.stringify(first.events)).toContain("started");
    await first.agent.say({ when: "alone", text: "wait" });
    await first.agent.stop(null);
    expect(await first.settled.next()).toBe(true);
  } finally {
    await first.session.close();
  }
  const later = await setup("full", first.session.id);
  try {
    expect(later.session.id).toBe(first.session.id);
    await later.agent.say({ when: "alone", text: "continue" });
    await later.settled.next();
    expect(JSON.stringify(later.events)).toContain("resumed");
  } finally {
    await later.session.close();
  }
  await expect(setup("supervised", undefined, "ok", "another@example.invalid")).rejects.toMatchObject({
    code: "unauthorized",
  });
  await expect(setup("full", undefined, "managed")).rejects.toMatchObject({ code: "unsupported" });
});

// spec: DMN-1732
test("an SDK request can be answered once, and unattended work never overrides a mandatory prompt", async () => {
  for (const access of ["supervised", "full"] as const) {
    const { agent, session, events, pending, settled } = await setup(access);
    try {
      await agent.say({ when: "alone", text: "permission" });
      if (access === "supervised") {
        const answer = {
          interactionId: await pending.next(),
          response: { confirmed: true },
          resolution: { client: "window", by: "client" as const },
        };
        await agent.answer(answer);
        await expect(agent.answer(answer)).rejects.toMatchObject({ code: "already_resolved" });
      }
      await settled.next();
      expect(JSON.stringify(events)).toContain(access === "supervised" ? "allow" : "deny");
      expect(pending.pending).toBe(0);
    } finally {
      await session.close();
    }
  }
});

// spec: DMN-1732
test("wrong Claude session IDs and missing results cannot publish a successful answer", async () => {
  for (const model of ["wrong", "ok"]) {
    const { agent, session, events, settled } = await setup("full", undefined, model);
    try {
      await agent.say({ when: "alone", text: model === "ok" ? "lost" : "one" });
      await settled.next();
      expect(JSON.stringify(events)).toContain("may have run");
      expect(JSON.stringify(events)).not.toContain("started");
    } finally {
      await session.close();
    }
  }
});
