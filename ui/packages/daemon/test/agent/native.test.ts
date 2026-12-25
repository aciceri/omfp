// Races at the boundary between accepting, stopping and settling native work (DMN-1729).
import { expect, test } from "bun:test";
import { activity, type ThreadEvent } from "@omfp/core";
import { NativeConversation, type Turn } from "../../src/native/conversation.ts";
import { RpcFailure } from "../../src/rpc.ts";
import { Signals } from "../workspace/harness.ts";

function open() {
  const turns = new Signals<{ text: string; turn: Turn; end: () => void }>();
  const events: ThreadEvent[] = [];
  const settled = new Signals<boolean>();
  const agent = new NativeConversation(
    {
      run: async ({ text }, turn) => {
        if (text === "refused") throw new RpcFailure("omp_error", "This test refused the turn");
        const gate = Promise.withResolvers<void>();
        turns.push({ text, turn, end: gate.resolve });
        turn.accept();
        await gate.promise;
      },
    },
    (e) => {
      events.push(e);
      const step = activity(e);
      if (step?.type === "agent_settled") settled.push(step.aborted);
    },
  );
  return { agent, events, settled, turns };
}

// spec: DMN-1729
test("failed admission is invisible, queued work is ordered and late output never reaches the next turn", async () => {
  const { agent, events, turns, settled } = open();
  await expect(agent.say({ text: "refused", when: "alone" })).rejects.toMatchObject({ code: "omp_error" });
  expect(events).toHaveLength(0);
  await agent.say({ text: "open", when: "alone" });
  const first = await turns.next();
  await agent.say({ text: "last", when: "after" });
  await agent.say({ text: "next", when: "soon" });
  await expect(agent.say({ text: "now", when: "into-turn" })).rejects.toMatchObject({ code: "unsupported" });
  first.end();
  const next = await turns.next();
  expect(next.text).toBe("next");
  first.turn.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "stale" }] } });
  expect(JSON.stringify(events)).not.toContain("stale");
  next.end();
  const last = await turns.next();
  expect(last.text).toBe("last");
  last.end();
  expect(await settled.next()).toBe(false);
  expect(await settled.next()).toBe(false);
  expect(await settled.next()).toBe(false);
  expect(settled.pending).toBe(0);
});

// spec: DMN-1729
test("Stop waits for the matching terminal event, rejects new work and returns image drafts once", async () => {
  const { agent, turns, settled } = open();
  const image = { type: "image" as const, mimeType: "image/png", data: "AAA=" };
  await agent.say({ text: "running", when: "alone" });
  const active = await turns.next();
  await agent.say({ text: "later", when: "after", images: [image] });
  image.data = "changed";
  const stopped = agent.stop(null);
  const also = agent.stop(null);
  expect(() => agent.queue.queueRemove({ queue: "followUp", message: "later" })).toThrow(/stopping/);
  expect(() => agent.queue.queuePromote({ queue: "followUp", message: "later" })).toThrow(/stopping/);
  expect(active.turn.signal.aborted).toBe(true);
  await expect(agent.say({ text: "too early", when: "soon" })).rejects.toMatchObject({ code: "conflict" });
  expect(settled.pending).toBe(0);
  active.end();
  expect(await stopped).toEqual({ soon: [], after: [{ text: "later", images: [{ ...image, data: "AAA=" }] }] });
  expect(await also).toEqual({ soon: [], after: [] });
  expect(await settled.next()).toBe(true);
  expect(turns.pending).toBe(0);
});

// spec: DMN-1729
test("Stop during admission waits for the receipt and terminal event, and a double acknowledgement publishes once", async () => {
  const ready = Promise.withResolvers<void>();
  const terminal = Promise.withResolvers<void>();
  const steps: string[] = [];
  const agent = new NativeConversation(
    {
      async run(_input, turn) {
        await ready.promise;
        expect(turn.signal.aborted).toBe(true);
        turn.accept();
        turn.accept();
        await terminal.promise;
      },
    },
    (event) => steps.push(activity(event)?.type ?? "unexpected"),
  );
  const admission = agent.say({ text: "send", when: "alone" });
  const stop = agent.stop(null);
  ready.resolve();
  await admission;
  expect(steps).toEqual(["agent_start", "message_end"]);
  terminal.resolve();
  await stop;
  expect(steps).toEqual(["agent_start", "message_end", "agent_settled"]);
});

// spec: DMN-1729, DMN-1824, PRT-635, PRT-658
test("a lost acknowledgement blocks automatic retries, preserves waiting drafts and reports an uncertain outcome", async () => {
  const waiting = Promise.withResolvers<void>();
  let calls = 0;
  const agent = new NativeConversation(
    {
      async run(_input, turn) {
        calls++;
        turn.accept();
        await waiting.promise;
        throw new Error("private provider payload");
      },
    },
    () => {},
  );
  await agent.say({ text: "one", when: "alone" });
  await agent.say({ text: "two", when: "after" });
  const stopping = agent.stop(null);
  waiting.resolve();
  await expect(stopping).rejects.toMatchObject({ code: "thread_failed", details: { effect: "unknown", waiting: 1 } });
  for (const when of ["alone", "soon", "after", "into-turn"] as const) {
    const blocked: unknown = await agent.say({ text: "third", when }).catch((failure: unknown) => failure);
    expect(blocked).toBeInstanceOf(RpcFailure);
    if (!(blocked instanceof RpcFailure)) throw new Error("A lost turn must block later messages.");
    expect(blocked.code).toBe("thread_failed");
    expect(blocked.details).toEqual({ previousEffect: "unknown", waiting: 1 });
    expect(blocked.message).toMatch(/previous.*uncertain.*[Cc]heck/);
    expect(blocked.message).not.toContain("private");
  }
  await expect(agent.stop(null)).rejects.toMatchObject({ details: { effect: "unknown", waiting: 1 } });
  expect(() => agent.queue.queueRemove({ queue: "followUp", message: "two" })).toThrow(/lost contact/);
  expect(calls).toBe(1);
});

// spec: DMN-1772, DMN-2042
test("removing a native queued draft returns its images when present and omits images when absent", async () => {
  const { agent, turns } = open();
  await agent.say({ text: "open", when: "alone" });
  const first = await turns.next();
  const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
  await agent.say({ text: "with-image", images: [image], when: "soon" });
  await agent.say({ text: "plain", when: "after" });
  expect(agent.queue.queueRemove({ queue: "steering", message: "with-image" })).toEqual({
    removed: true,
    images: [image],
  });
  expect(agent.queue.queueRemove({ queue: "followUp", message: "plain" })).toEqual({ removed: true });
  first.end();
});
