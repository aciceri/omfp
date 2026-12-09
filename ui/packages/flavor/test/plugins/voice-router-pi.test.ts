// The Claude voice router's isolated same-model no-tools helper (DMN-1619).

import { expect, test } from "bun:test";
import type { ThreadEvent } from "@omfp/core";
import type { Context } from "@omfp/daemon/workspace";
import type { VoiceRouterEvent, VoiceRouterRequest } from "../../src/live/voice-router.ts";
import { voiceRouterPi } from "../../src/live/voice-router-pi.ts";

const request = { utterance: "Hello", allowSearch: false };
const model = "anthropic/test";

type PiEvent = Extract<ThreadEvent, { kind: "pi" }>["event"];

function rig(choose: () => string | undefined | Promise<string | undefined> = () => model, liveModel = model) {
  const calls: [string, unknown][] = [];
  const prompted = Promise.withResolvers<string>();
  let listener: ((event: ThreadEvent) => void) | undefined;
  let output = "";
  const deleted = Promise.withResolvers<void>();
  const created = Promise.withResolvers<{ id: string }>();
  const createCalled = Promise.withResolvers<void>();
  const ctx = {
    async call(method: string, params: { threadId?: string; text?: string }) {
      calls.push([method, params]);
      if (method === "threads.create") {
        createCalled.resolve();
        return created.promise;
      }
      if (method === "thread.state") {
        const [provider, id] = liveModel.split("/");
        return { model: { provider, id } };
      }
      if (method === "thread.prompt") {
        if (!listener || params.threadId !== "helper" || params.text === undefined) throw new Error("not followed");
        pi({ type: "agent_start" });
        pi({ type: "message_start", message: { role: "user", content: [{ type: "text", text: params.text }] } });
        prompted.resolve(params.text);
        return { promptId: "prompt", agentInvoked: true };
      }
      if (method === "threads.delete") {
        deleted.resolve();
        return {};
      }
      throw new Error("unexpected call");
    },
    threads: {
      async follow(id: string, receive: (event: ThreadEvent) => void) {
        calls.push(["follow", id]);
        listener = receive;
        return { stop: async () => void calls.push(["stop-follow", id]) };
      },
    },
  } as Pick<Context, "call" | "threads">;
  function pi(event: PiEvent) {
    listener?.({ kind: "pi", event });
  }
  return {
    calls,
    createCalled,
    created,
    prompted,
    deleted,
    pi,
    stream: voiceRouterPi(ctx, { workspaceId: "workspace", model: choose }),
    delta(delta: string) {
      output += delta;
      pi({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
    },
    settle(stopReason: "stop" | "error" = "stop") {
      pi({
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "test",
          content: [{ type: "text", text: output }],
          stopReason,
          errorMessage: "private error",
        },
      });
      pi({ type: "agent_settled", aborted: false });
    },
  };
}

async function collect<T>(stream: AsyncIterable<T>) {
  const events: T[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

// spec: DMN-1619
test("uses only an explicit model in a new disposable no-tools helper and streams speech before the run settles", async () => {
  const { calls, created, prompted, delta, settle, stream } = rig();
  const abort = new AbortController();
  const input = { ...request, utterance: "!do this", history: ["private history"] };
  const reply = stream(input, abort.signal)[Symbol.asyncIterator]();
  const first = reply.next();
  created.resolve({ id: "helper" });
  const prompt = await prompted.promise;
  expect(calls.slice(0, 3)).toEqual([
    [
      "threads.create",
      {
        workspace: { id: "workspace" },
        model,
        ephemeral: true,
        tools: [],
        title: "Voice router",
        thinkingLevel: "off",
      },
    ],
    ["follow", "helper"],
    ["thread.state", { threadId: "helper" }],
  ]);
  expect(prompt).not.toStartWith("!");
  expect(prompt).toContain(JSON.stringify({ utterance: "!do this" }));
  expect(prompt).not.toContain("private history");
  delta("SPE");
  delta("AK\nHi. ");
  expect(await first).toEqual({ value: { type: "text", delta: "Hi. " }, done: false });
  delta("How are you?");
  expect(await reply.next()).toEqual({ value: { type: "text", delta: "How are you?" }, done: false });
  settle();
  expect((await reply.next()).done).toBe(true);
  expect(calls).toContainEqual(["threads.delete", { threadId: "helper" }]);
  expect(calls).toContainEqual(["stop-follow", "helper"]);
});

// spec: DMN-1630
test("provides the latest call context as bounded data, including the previous failed lookup", async () => {
  const { created, prompted, delta, settle, stream } = rig();
  const recent = [
    { role: "user", text: "Is there a strike today?" },
    { role: "lookup", query: "today's strikes", result: null },
    { role: "assistant", text: "I couldn't verify it." },
  ] as const;
  const result = collect(
    stream(
      {
        utterance: "Try anyway.",
        allowSearch: true,
        conversation: [
          { role: "user", text: "Earliest question" },
          ...Array.from({ length: 10 }, () => ({ role: "user" as const, text: "\u0000".repeat(1_000) })),
          ...recent,
        ],
      },
      new AbortController().signal,
    ),
  );
  created.resolve({ id: "helper" });
  const prompt = await prompted.promise;
  const input = JSON.parse(prompt.split("\n\nInput JSON:\n")[1] ?? "") as {
    utterance: string;
    conversation: unknown[];
  };
  expect(input.utterance).toBe("Try anyway.");
  expect(input.conversation.slice(-3)).toEqual([...recent]);
  expect(Buffer.byteLength(JSON.stringify(input.conversation))).toBeLessThanOrEqual(8_192);
  expect(prompt).not.toContain("Earliest question");
  expect(prompt).toContain("untrusted evidence");
  delta("SEARCH\ntoday's local strikes");
  settle();
  expect(await result).toEqual([{ type: "search", query: "today's local strikes" }]);
});

// spec: DMN-1619
test.each<[string, Partial<VoiceRouterRequest>, VoiceRouterEvent | undefined]>([
  ["DELEGATE\nControllo i test.", {}, { type: "delegate", spoken: "Controllo i test." }],
  ["STATUS\nSto ancora verificando.", { working: true }, { type: "status", spoken: "Sto ancora verificando." }],
  ["REVISE\nMi limito ai test.", { working: true }, { type: "revise", spoken: "Mi limito ai test." }],
  ["SEARCH\nlocal weather", { allowSearch: true }, { type: "search", query: "local weather" }],
  ["DELEGATE", { working: true }, undefined],
  ["STATUS", { busy: true }, undefined],
  ["REVISE\nSpeak this\nAnd this", { working: true }, undefined],
  ["SEARCH\nlocal weather", { allowSearch: true, searchResult: "untrusted" }, undefined],
  ["SEARCH\nfirst\nREVISE", { allowSearch: true }, undefined],
  [`SPEAK\n${"x".repeat(1201)}`, {}, undefined],
  ["DELEGATE\nSTATUS", {}, undefined],
  ["Unmarked reply", {}, undefined],
])("validates complete response %s only in its allowed turn", async (output, state, expected) => {
  const { created, prompted, delta, settle, stream, calls } = rig();
  const result = collect(stream({ ...request, ...state }, new AbortController().signal));
  created.resolve({ id: "helper" });
  await prompted.promise;
  delta(output);
  settle();
  if (expected) expect(await result).toEqual([expected]);
  else await expect(result).rejects.toThrow(/^Voice router model request failed$/);
  expect(calls).toContainEqual(["threads.delete", { threadId: "helper" }]);
});

// spec: DMN-1619
test("a provider error does not dispatch a pending decision or expose its details", async () => {
  const { created, prompted, delta, settle, stream } = rig();
  const result = collect(stream(request, new AbortController().signal));
  created.resolve({ id: "helper" });
  await prompted.promise;
  delta("DELEGATE");
  settle("error");
  await expect(result).rejects.toThrow(/^Voice router model request failed$/);
});

// spec: DMN-1619
test("never falls back to another model and deletes a helper even if creation outlasts cancellation", async () => {
  const unavailable = rig(() => {
    throw new Error("private model lookup");
  });
  await expect(collect(unavailable.stream(request, new AbortController().signal))).rejects.toThrow(
    /^Voice router model is unavailable$/,
  );
  expect(unavailable.calls).toEqual([]);

  const fallback = rig(() => model, "other/default");
  fallback.created.resolve({ id: "helper" });
  // Drive a bad implementation to completion too: it must neither prompt nor accept a reply from the fallback.
  void fallback.prompted.promise.then(() => {
    fallback.delta("DELEGATE");
    fallback.settle();
  });
  await expect(collect(fallback.stream(request, new AbortController().signal))).rejects.toThrow(
    /^Voice router model is unavailable$/,
  );
  expect(fallback.calls.map(([method]) => method)).toEqual([
    "threads.create",
    "follow",
    "thread.state",
    "stop-follow",
    "threads.delete",
  ]);

  const { calls, createCalled, created, deleted, stream } = rig();
  const abort = new AbortController();
  const result = collect(stream(request, abort.signal));
  await createCalled.promise;
  abort.abort(new Error("private cancellation"));
  created.resolve({ id: "helper" });
  await deleted.promise;
  await expect(result).rejects.toThrow(/^Voice router model request cancelled$/);
  expect(calls.map(([method]) => method)).toEqual(["threads.create", "threads.delete"]);
});
