// Cross the real app-server stdio boundary with scripted turns and no user credentials (DMN-1731).
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { activity, type ThreadEvent } from "@omfp/core";
import { profileEnvironment } from "../../src/native/account.ts";
import { type Bridge, openBridge } from "../../src/native/bridge.ts";
import { openCodex } from "../../src/native/codex.ts";
import { NativeConversation } from "../../src/native/conversation.ts";
import { within } from "../kernel/support.ts";
import { Signals } from "../workspace/harness.ts";

async function setup(
  full = false,
  resume?: string,
  variant = "normal",
  login = "approved@example.invalid",
  bridge?: Bridge["config"],
  thinkingLevel?: string,
  waitForDelivery?: (published: number) => Promise<void> | undefined,
) {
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
        ...(waitForDelivery && { waitForDelivery: () => waitForDelivery(events.length) }),
        login,
        env: profileEnvironment("codex", { home: root }),
        access: full ? "full" : "supervised",
        ...(bridge && { bridge }),
        ...(thinkingLevel && { thinkingLevel }),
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

// spec: DMN-1815, DMN-1792
test("Codex can report readiness separately from the tool list, only for this thread and until withdrawn", async () => {
  for (const variant of ["ready", "absent", "other", "disabled", "unknown", "missing", "partial", "withdrawn"]) {
    const bridge = openBridge(async () => "unused");
    try {
      const f = await setup(true, "thread-native", `startup-${variant}`, undefined, bridge.config);
      try {
        await bridge.ready();
        if (variant === "ready") {
          await f.agent.say({ text: "one", when: "alone" });
          expect(await f.settled.next()).toBe(false);
        }
        const before = f.events.length;
        await expect(f.agent.say({ text: "must not run", when: "alone" })).rejects.toThrow(/OMFP tools/);
        expect(f.events).toHaveLength(before);
      } finally {
        await f.close();
      }
    } finally {
      await bridge.close();
    }
  }
}, 20000);

// spec: DMN-1794
test("an unattended Codex approval still belongs to the account that accepted the turn", async () => {
  const { agent, events, requests, settled, close } = await setup(true, undefined, "switch-on-approval");
  try {
    await agent.say({ text: "approve", when: "alone" });
    await settled.next();
    expect(requests.pending).toBe(0);
    expect(JSON.stringify(events)).toContain("decline");
  } finally {
    await close();
  }
});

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

// spec: DMN-2119, DMN-1731
test("Stop reaches Codex during a pause in delivery of early notifications", async () => {
  const pause = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<void>();
  const watch = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      interrupted.resolve();
      return new Response("ok");
    },
  });
  try {
    const f = await setup(true, undefined, `watch-interrupt-${watch.port}`, undefined, undefined, undefined, (n) => {
      if (n < 100) return;
      reached.resolve();
      return pause.promise;
    });
    try {
      await f.agent.say({ text: "held burst", when: "alone" });
      await within("delivery to pause", reached.promise, undefined, 2000);
      const stop = f.agent.stop(null);
      try {
        await within("the interrupt before delivery resumes", interrupted.promise, undefined, 2000);
      } finally {
        pause.resolve();
        await stop;
      }
      expect(await f.settled.next()).toBe(true);
    } finally {
      pause.resolve();
      await f.close();
    }
  } finally {
    await watch.stop(true);
  }
}, 10000);

// spec: DMN-2119, DMN-2117, DMN-1731
test.each(["early burst", "long tools"])("Codex pauses %s for delivery without overtaking the turn", async (text) => {
  const pause = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<number>();
  let held = false;
  const { agent, events, settled, close } = await setup(
    true,
    undefined,
    "normal",
    undefined,
    undefined,
    undefined,
    (n) => {
      if (n < 100 || held) return;
      held = true;
      reached.resolve(n);
      return pause.promise;
    },
  );
  try {
    const accepted = agent.say({ text, when: "alone" });
    const done = settled.next();
    const count = await Promise.race([reached.promise, done.then(() => -1)]);
    expect(count).toBeGreaterThanOrEqual(100);
    expect(events.length).toBe(count);
    pause.resolve();
    await accepted;
    expect(await done).toBe(false);
    expect(JSON.stringify(events.slice(-4))).toContain(text === "early burst" ? "accepted" : "finished");
  } finally {
    pause.resolve();
    await close();
  }
});

// spec: DMN-2117, DMN-1731
test("Codex releases only the accepted turn's early notifications, in order", async () => {
  const { agent, settled, events, close } = await setup(true);
  try {
    await expect(agent.say({ text: "refused burst", when: "alone" })).rejects.toMatchObject({ code: "omp_error" });
    expect(events.map(activity).some((step) => step?.type === "message_end")).toBe(false);
    await agent.say({ text: "early burst", when: "alone" });
    expect(await settled.next()).toBe(false);
    const replies = events
      .map(activity)
      .flatMap((step) =>
        step?.type === "message_end" && step.message.role === "assistant" ? [step.message.content] : [],
      );
    expect(replies).toEqual(
      [...Array.from({ length: 1200 }, (_, i) => String(i)), "accepted"].map((text) => [{ type: "text", text }]),
    );
  } finally {
    await close();
  }
});

// spec: DMN-2115, DMN-1776, DMN-1731, DMN-2117
test.each(["long tools", "long replies"])(
  "Codex stays usable after %s and ignores even the earliest duplicate",
  async (text) => {
    const { agent, events, settled, close } = await setup(true);
    try {
      await agent.say({ text, when: "alone" });
      expect(await settled.next()).toBe(false);
      const steps = events.map(activity);
      const starts = steps.flatMap((s) => (s?.type === "tool_execution_start" ? [s.toolCallId] : []));
      const ends = steps.flatMap((s) => (s?.type === "tool_execution_end" && !s.isError ? [s.toolCallId] : []));
      const replies = steps.flatMap((s) =>
        s?.type === "message_end" && s.message.role === "assistant" && s.message.stopReason === "stop"
          ? [s.message]
          : [],
      );
      expect(starts.length).toBe(text === "long tools" ? 8_301 : 1);
      expect(new Set(starts).size).toBe(starts.length);
      expect(ends.length).toBe(starts.length);
      expect(ends.at(-1)).toBe(starts[0]);
      expect(new Set(ends)).toEqual(new Set(starts));
      expect(replies.length).toBe(text === "long tools" ? 2 : 8_302);
      expect(replies.at(-1)?.content).toEqual([{ type: "text", text: "finished" }]);
      expect(steps.filter((s) => s?.type === "message_update")).toHaveLength(1);
      await agent.say({ text: "Status?", when: "alone" });
      expect(await settled.next()).toBe(false);
      expect(JSON.stringify(events.slice(-4))).toContain("reply Status?");
      expect(settled.pending).toBe(0);
    } finally {
      await close();
    }
  },
  15_000,
);

// spec: DMN-1731, DMN-1824
test("a native process loss settles once and cannot dispatch to a replacement or leak provider diagnostics", async () => {
  const { agent, events, settled, close } = await setup();
  try {
    await agent.say({ text: "lost", when: "alone" });
    await settled.next();
    expect(settled.pending).toBe(0);
    expect(JSON.stringify(events)).toContain("may have run");
    await expect(agent.say({ text: "retry", when: "alone" })).rejects.toMatchObject({
      details: { previousEffect: "unknown" },
    });
  } finally {
    await close();
  }
});

// spec: DMN-2032
test("Codex discovers reasoning efforts from model/list, applies initial and live effort on turn/start, and omits thinking when absent", async () => {
  const first = await setup(true, undefined, "normal", "approved@example.invalid", undefined, "high");
  try {
    expect(first.session.choices?.thinking).toBeDefined();
    expect(await first.session.choices?.thinking?.levels()).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect((await first.session.choices?.current())?.thinkingLevel).toBe("high");
    await first.agent.say({ text: "effort?", when: "alone" });
    expect(await first.settled.next()).toBe(false);
    expect(JSON.stringify(first.events)).toContain("effort=high");

    const updated = await first.session.choices?.thinking?.set("xhigh");
    expect(updated?.thinkingLevel).toBe("xhigh");
    await first.agent.say({ text: "effort?", when: "alone" });
    expect(await first.settled.next()).toBe(false);
    expect(JSON.stringify(first.events)).toContain("effort=xhigh");

    expect(() => first.session.choices?.thinking?.set("bogus")).toThrow(/Unknown reasoning level/);
  } finally {
    await first.close();
  }

  const legacy = await setup(true, undefined, "no-effort");
  try {
    expect(legacy.session.choices?.thinking).toBeUndefined();
  } finally {
    await legacy.close();
  }
});
