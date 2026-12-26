// Independent native Claude Code threads and their permission callback (DMN-1732).
import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { activity, type ThreadEvent } from "@omfp/core";
import { openBridge } from "../../src/native/bridge.ts";
import { openClaude } from "../../src/native/claude.ts";
import { NativeConversation } from "../../src/native/conversation.ts";
import { requireTools } from "../../src/native/readiness.ts";
import { Signals } from "../workspace/harness.ts";

async function setup(
  access: "full" | "supervised",
  resume?: string,
  model = "ok",
  login = "approved@example.invalid",
  bridge?: ReturnType<typeof openBridge>,
  thinkingLevel?: string,
) {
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
      ...(bridge && { bridge: bridge.config }),
      ...(thinkingLevel && { thinkingLevel }),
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

// spec: DMN-1781
test("a partial Claude implementation still releases its opening session", async () => {
  const failure = await setup("full", undefined, "partial").catch((error: unknown) => error);
  expect(failure).toMatchObject({
    code: "unsupported",
    details: { cleanup: [{ resource: "Claude", code: "unavailable" }] },
  });
  expect(String(failure)).not.toContain("private");
});

// spec: DMN-1732, DMN-1781
test("a failed Claude interrupt leaves the turn uncertain even when closing also fails", async () => {
  const { agent, session, events, settled } = await setup("full", undefined, "closeOnly");
  await agent.say({ when: "alone", text: "wait" });
  await expect(agent.stop(null)).rejects.toMatchObject({ code: "thread_failed", details: { effect: "unknown" } });
  expect(await settled.next()).toBe(true);
  await expect(session.close()).rejects.toMatchObject({
    details: { cleanup: [{ resource: "Claude", code: "unavailable" }] },
  });
  expect(JSON.stringify(events)).not.toContain("private");
});

// spec: DMN-1732, DMN-1781
test("an SDK close failure keeps the original startup refusal without exposing vendor diagnostics", async () => {
  const error: unknown = await setup("full", undefined, "paired").catch((error: unknown) => error);
  expect(error).toMatchObject({
    code: "unsupported",
    message: expect.stringContaining("No prompt was sent"),
    details: { cleanup: [{ resource: "Claude", code: "unavailable" }] },
  });
  expect(String(error) + JSON.stringify(error)).not.toContain("private");
});

// spec: DMN-1781, DMN-1805
test("Claude waits for the SDK's last write once, preserving the completed turn or the opening refusal", async () => {
  const { agent, session, events, settled } = await setup("supervised", undefined, "drain");
  await agent.say({ when: "alone", text: "open" });
  expect(await settled.next()).toBe(false);
  const cleanup = { cleanup: [{ resource: "Claude", code: "EIO" }] };
  for (const result of await Promise.allSettled([session.close(), session.close()])) {
    expect(result).toMatchObject({ status: "rejected", reason: { code: "thread_failed", details: cleanup } });
  }
  expect(JSON.stringify(events)).toContain("started");
  const denied = await setup("supervised", undefined, "drain", "unmatched@example.invalid").catch(
    (error: unknown) => error,
  );
  expect(denied).toMatchObject({ code: "unauthorized", details: cleanup });
  expect(String(denied) + JSON.stringify(denied)).not.toContain("private");
});

// spec: DMN-1781
test("successful Claude work keeps its receipt if the SDK later fails to close", async () => {
  const { agent, session, events, settled } = await setup("full", undefined, "closeOnly");
  await agent.say({ when: "alone", text: "open" });
  expect(await settled.next()).toBe(false);
  const close = session.close();
  await expect(close).rejects.toMatchObject({
    code: "thread_failed",
    details: { cleanup: [{ resource: "Claude", code: "unavailable" }] },
  });
  await expect(close).rejects.not.toThrow("private");
  expect(JSON.stringify(events)).toContain("started");
});

// spec: DMN-1767
test("Stop during a withheld identity answer withdraws queued messages and starts no turn", async () => {
  const f = await setup("full", undefined, "checking");
  try {
    const pending = f.agent.say({ when: "alone", text: "never accepted" }).catch((error: unknown) => error);
    await f.agent.say({ when: "after", text: "return me" });
    const stopped = await f.agent.stop(null);
    expect(await pending).toMatchObject({
      code: "conflict",
      message: expect.stringMatching(/stopped before dispatch/),
    });
    expect(stopped.after.map((m) => m.text)).toEqual(["return me"]);
    expect(f.events.map(activity).some((a) => a?.type === "agent_start")).toBe(false);
    await f.agent.say({ when: "alone", text: "after stop" });
    expect(await f.settled.next()).toBe(false);
  } finally {
    await f.session.close();
  }
}, 2500);

// spec: DMN-1784
test("only a private, confirmed Claude tool registration can start a bridged thread", async () => {
  const pure = await setup("full", undefined, "legacy");
  await pure.session.close();
  const bridge = openBridge(async () => "unused");
  try {
    for (const model of ["legacy", "foreign", "refused", "replaced", "noanswer"]) {
      const result: unknown = await setup("full", undefined, model, undefined, bridge).catch((cause: unknown) => cause);
      expect(result).toMatchObject({ code: "unsupported", message: expect.stringContaining("setMcpServers") });
      expect(JSON.stringify(result)).not.toContain("private SDK failure");
    }
  } finally {
    await bridge.close();
  }
});

// spec: DMN-1815, DMN-1784
test("the SDK must still offer every tool before a follow-up enters the conversation", async () => {
  const bridge = openBridge(async () => "unused");
  try {
    const f = await setup("full", undefined, "removed", undefined, bridge);
    try {
      await bridge.ready();
      await f.agent.say({ when: "alone", text: "first" });
      await f.settled.next();
      const before = f.events.length;
      await expect(f.agent.say({ when: "alone", text: "second" })).rejects.toThrow(/OMFP tools/);
      expect(f.events).toHaveLength(before);
    } finally {
      await f.session.close();
    }
  } finally {
    await bridge.close();
  }
});

// spec: DMN-1815
test("a pending tool status can settle, but a stop abandons the check without a retry", async () => {
  const tools = ["omfp_call", "omfp_catalog", "omfp_eval"].map((name) => ({ name }));
  const connected = { name: "omfp", status: "connected", tools };
  let calls = 0;
  const controller = new AbortController();
  await requireTools("claude", controller.signal, async () => [
    ++calls === 1 ? { name: "omfp", status: "pending" } : connected,
  ]);
  expect(calls).toBe(2);
  for (const response of [null, [], [connected, connected], [{ ...connected, tools: [...tools.slice(0, 2), null] }]]) {
    await expect(requireTools("claude", controller.signal, async () => response)).rejects.toMatchObject({
      code: "unsupported",
    });
  }
  await expect(
    requireTools("claude", controller.signal, async () => {
      throw new Error("private diagnostic");
    }),
  ).rejects.toThrow(/No prompt was sent/);
  const started = Promise.withResolvers<void>();
  const check = requireTools("claude", controller.signal, () => {
    calls++;
    started.resolve();
    return new Promise<never>(() => {});
  });
  await started.promise;
  controller.abort();
  await expect(check).rejects.toThrow(/No prompt was sent/);
  expect(calls).toBe(3);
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

// spec: DMN-2032
test("Claude discovers effort levels, applies initial and live effort via applyFlagSettings, and omits thinking when unsupported", async () => {
  const first = await setup("full", undefined, "ok", "approved@example.invalid", undefined, "xhigh");
  try {
    expect(first.session.choices?.thinking).toBeDefined();
    expect(await first.session.choices?.thinking?.levels()).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect((await first.session.choices?.current())?.thinkingLevel).toBe("xhigh");
    await first.agent.say({ when: "alone", text: "effort?" });
    expect(await first.settled.next()).toBe(false);
    expect(JSON.stringify(first.events)).toContain("effort=xhigh");

    const updated = await first.session.choices?.thinking?.set("max");
    expect(updated?.thinkingLevel).toBe("max");
    await first.agent.say({ when: "alone", text: "effort?" });
    expect(await first.settled.next()).toBe(false);
    expect(JSON.stringify(first.events)).toContain("effort=max");

    await expect(first.session.choices?.thinking?.set("bogus")).rejects.toMatchObject({ code: "bad_request" });
  } finally {
    await first.session.close();
  }

  const rejecting = await setup("full", undefined, "reject-effort");
  try {
    await expect(rejecting.session.choices?.thinking?.set("low")).rejects.toMatchObject({ code: "unsupported" });
  } finally {
    await rejecting.session.close();
  }

  const legacy = await setup("full", undefined, "no-effort");
  try {
    expect(legacy.session.choices?.thinking).toBeUndefined();
  } finally {
    await legacy.session.close();
  }
});
