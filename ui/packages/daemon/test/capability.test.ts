// DMN-1722, DMN-1724. Capabilities (capability.ts): what one side of a port asks of the other is declared once; the side that answers and
// the side that asks are both made from that declaration.

import { expect, test } from "bun:test";
import { decode } from "@omfp/core";
import { EFFECT_UNKNOWN } from "@omfp/protocol";
import { Conversation } from "../src/agent/conversation.ts";
import { asking, type Does, nothing, request, serve } from "../src/capability.ts";
import { Endpoint, RpcFailure } from "../src/rpc.ts";

/** Two endpoints wired to each other, as the kernel and a host are through a worker's port. */
function connected(): { asker: Endpoint; answerer: Endpoint } {
  const asker: Endpoint = new Endpoint({
    postMessage: (message) => queueMicrotask(() => answerer.receive(structuredClone(message))),
  });
  const answerer: Endpoint = new Endpoint({
    postMessage: (message) => queueMicrotask(() => asker.receive(structuredClone(message))),
  });
  return { asker, answerer };
}

/** A counter behind a port: what may be asked of it, and nothing of how it counts. */
const Counter = {
  /** Adds `by` and answers the new count. */
  add: request("counter.add", decode.struct({ by: decode.int }), decode.struct({ count: decode.int })),
  /** Answers the count. */
  read: request("counter.read", nothing, decode.struct({ count: decode.int }), 5_000),
};

const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

// spec: DMN-1722
test("what implements a capability answers the requests the other side asks by it", async () => {
  const { asker, answerer } = connected();
  let count = 0;
  const counting: Does<typeof Counter> = {
    add: async ({ by }) => {
      count += by;
      return { count };
    },
    read: async () => ({ count }),
  };
  serve(answerer, Counter, counting);
  const sent: [string, unknown, number | undefined][] = [];
  const counter = asking(Counter, (name, asked, deadlineMs) => {
    sent.push([name, asked, deadlineMs]);
    return asker.call(name, asked, deadlineMs);
  });

  expect(await counter.add({ by: 2 })).toEqual({ count: 2 });
  expect(await counter.add({ by: 3 })).toEqual({ count: 5 });
  expect(await counter.read(null)).toEqual({ count: 5 });
  // Each request goes by its own name, with what was asked and its own deadline.
  expect(sent).toEqual([
    ["counter.add", { by: 2 }, undefined],
    ["counter.add", { by: 3 }, undefined],
    ["counter.read", null, 5_000],
  ]);
  // @ts-expect-error: what is asked has the request's type.
  void (() => counter.add({ by: "2" }));
});

// spec: DMN-1722
test("a refusal of what implements a request reaches the asker as it was thrown", async () => {
  const { asker, answerer } = connected();
  serve(answerer, Counter, {
    add: async () => {
      throw new RpcFailure("conflict", "the counter is full", { count: 9 });
    },
    read: async () => ({ count: 9 }),
  });
  const counter = asking(Counter, (name, asked) => asker.call(name, asked));

  const failure = await rejection(counter.add({ by: 1 }));

  expect(failure).toBeInstanceOf(RpcFailure);
  if (!(failure instanceof RpcFailure)) return;
  expect([failure.code, failure.message, failure.details]).toEqual(["conflict", "the counter is full", { count: 9 }]);
});

// spec: DMN-1722
test("an answer that is not what the request promises is refused, naming the request", async () => {
  const { asker, answerer } = connected();
  // A host that answers by another contract than the kernel's: nothing here goes through `serve`.
  answerer.handle("counter.add", () => ({ count: "five" }));
  answerer.handle("counter.read", () => null);
  const counter = asking(Counter, (name, asked) => asker.call(name, asked));

  for (const [answer, name] of [
    [() => counter.add({ by: 1 }), "counter.add"],
    [() => counter.read(null), "counter.read"],
  ] as const) {
    const failure = await rejection(answer());
    expect(failure).toBeInstanceOf(RpcFailure);
    if (!(failure instanceof RpcFailure)) return;
    expect(failure.code).toBe("internal");
    expect(failure.message).toContain(name);
    expect(failure.message).toContain("may have");
    expect(failure.details).toEqual(EFFECT_UNKNOWN);
  }
});

// spec: DMN-1724
test("a caller bypassing the conversation client cannot send a malformed message or answer", async () => {
  const { asker, answerer } = connected();
  const seen: unknown[] = [];
  serve(answerer, Conversation, {
    say: async (said) => {
      seen.push(said);
      return { promptId: "ok" };
    },
    stop: async () => {
      seen.push("stop");
      return { soon: [], after: [] };
    },
    answer: async (answer) => {
      seen.push(answer);
      return null;
    },
  });
  const dialog = { interactionId: "id", resolution: { by: "client", client: "test" } };
  for (const [action, payload] of [
    ["say", { text: "private", when: "followUp" }],
    ["say", { text: "private", when: "alone", images: [{ type: "image", data: 4, mimeType: "image/png" }] }],
    ["stop", {}],
    ["answer", { ...dialog, response: { confirmed: true, cancelled: true } }],
    ["answer", { ...dialog, response: { value: 42 } }],
    ["answer", { ...dialog, response: { data: new Date(0) } }],
    ["answer", { ...dialog, response: { answers: new Array(1_000_001) } }],
    ["answer", { ...dialog, response: { data: { nested: [Infinity] } } }],
    ["answer", { ...dialog, response: { answers: [] }, resolution: { by: "agent" } }],
  ] as const) {
    const name = Conversation[action].name;
    const failure = await rejection(asker.call(name, payload));
    expect(failure).toMatchObject({ code: "bad_request" });
    expect(String(failure)).toContain(name);
    expect(String(failure)).not.toContain("private");
  }
  expect(seen).toEqual([]);
  for (const response of [{ value: "" }, { data: {} }, { confirmed: false }, { answers: [] }, { cancelled: true }]) {
    expect(await asker.call(Conversation.answer.name, { ...dialog, response, extra: true })).toBeNull();
    expect(seen.at(-1)).toEqual({ ...dialog, response });
  }
});

// spec: DMN-1724
test("a received conversation message and a withdrawn queue are immutable snapshots", async () => {
  const { asker, answerer } = connected();
  const image = { type: "image" as const, data: "one", mimeType: "image/png" };
  let frozen = false;
  serve(answerer, Conversation, {
    say: async (said) => {
      frozen = Object.isFrozen(said) && Object.isFrozen(said.images) && Object.isFrozen(said.images?.[0]);
      return { promptId: "p" };
    },
    stop: async () => ({ soon: [], after: [{ text: "", images: [image] }] }),
    answer: async () => null,
  });
  const agent = asking(Conversation, (name, value) => asker.call(name, value));
  await agent.say({ text: "", images: [image], when: "alone" });
  expect(frozen).toBe(true);
  const queued = await agent.stop(null);
  expect(() => Object.assign(queued.after[0]?.images?.[0] ?? {}, { data: "two" })).toThrow();
  expect(queued.after).toEqual([{ text: "", images: [image] }]);
});
