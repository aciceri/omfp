// DMN-1723. A thread asks the same of Pi, a native harness and a scripted host.
// Only the setup that keeps a turn open varies between implementations.

import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { replay, type ThreadEvent } from "@omfp/core";
import type { Conversation } from "../../src/agent/conversation.ts";
import { type Does, readNotice } from "../../src/capability.ts";
import type { EvalResult } from "../../src/contracts.ts";
import { NativeConversation } from "../../src/native/conversation.ts";
import { RpcFailure } from "../../src/rpc.ts";
import { conversationWith, transcript, useThreadHosts } from "../thread/support.ts";
import { Signals } from "../workspace/harness.ts";

/** One agent in conversation, and how to bring it to a turn that stays open. */
interface Agent {
  conversation: Does<typeof Conversation>;
  /** The thread's events so far. */
  events: ThreadEvent[];
  /** Resolves with the next event of the thread. */
  next(): Promise<ThreadEvent>;
  /** What to say for a turn that stays open until `release`, or until a stop. */
  opening: string;
  release(): void;
}

const sandbox = useThreadHosts(fileURLToPath(new URL("../fixtures/faux-eval.ts", import.meta.url)));

/** A host of `entry` for a new thread; `evaluate` answers its agent's `omfp_eval`. */
async function hosted(entry: string, evaluate: () => Promise<EvalResult>): Promise<Omit<Agent, "opening" | "release">> {
  const init = sandbox.init();
  const events: ThreadEvent[] = [];
  const arrived = new Signals<ThreadEvent>();
  const host = sandbox.host(init, {
    entry: new URL(entry, import.meta.url),
    eval: evaluate,
    event(event) {
      events.push(event);
      arrived.push(event);
    },
  });
  await host.start();
  return { conversation: conversationWith(host), events, next: () => arrived.next() };
}

/** pi with a scripted model that asks the kernel for an `omfp_eval`: the turn stays open while that is unanswered. */
async function withPi(): Promise<Agent> {
  let gate = Promise.resolve();
  let open = () => {};
  const agent = await hosted("../../src/hosts/thread.ts", async () => {
    await gate;
    return { output: "2" };
  });
  return {
    ...agent,
    get opening() {
      gate = new Promise((resolve) => {
        open = resolve;
      });
      return "What is 1 + 1?";
    },
    release: () => open(),
  };
}

/** The tests' host without pi: its `hang` is a turn that stays open. */
async function withoutPi(): Promise<Agent> {
  const agent = await hosted("../fixtures/fake-thread-host.ts", async () => ({ output: "2" }));
  return { ...agent, opening: "hang", release: () => {} };
}

const pi = (event: ThreadEvent) => (event.kind === "pi" ? event.event : undefined);
const settlements = (events: ThreadEvent[]) => events.filter((event) => pi(event)?.type === "agent_settled").length;
/** The texts of the user's messages that showed, in order. */
const said = (events: ThreadEvent[]) =>
  events.flatMap((event) => {
    const each = pi(event);
    if (each?.type !== "message_end" || each.message.role !== "user") return [];
    const content = each.message.content;
    return [
      typeof content === "string"
        ? content
        : (content ?? []).map((block) => ("text" in block ? block.text : "")).join(""),
    ];
  });

/** Waits for the event that makes `holds` of the thread's events true. */
async function until(agent: Pick<Agent, "events" | "next">, holds: (events: ThreadEvent[]) => boolean): Promise<void> {
  while (!holds(agent.events)) await agent.next();
}

const refusal = async (answer: Promise<unknown>): Promise<string | undefined> =>
  answer.then(
    () => undefined,
    (error: unknown) => (error instanceof RpcFailure ? error.code : String(error)),
  );

async function withNative(): Promise<Agent> {
  const events: ThreadEvent[] = [];
  const arrived = new Signals<ThreadEvent>();
  const gate = Promise.withResolvers<void>();
  const conversation = new NativeConversation(
    {
      async run(input, turn) {
        turn.accept();
        if (input.text === "hang") {
          turn.signal.addEventListener("abort", () => gate.resolve(), { once: true });
          await gate.promise;
        }
      },
    },
    (sent) => {
      const event = readNotice(structuredClone(sent));
      events.push(event);
      arrived.push(event);
    },
  );
  return { conversation, events, next: () => arrived.next(), opening: "hang", release: gate.resolve };
}

// spec: DMN-1777
test("the test kernel also rejects a worker-supplied activation before evaluation", async () => {
  let calls = 0;
  const agent = await hosted("../fixtures/fake-thread-host.ts", async () => {
    calls++;
    return { output: "evaluated" };
  });
  const text = 'raw kernel.workspace_eval {"code":"return 1","activation":"old"}';
  await agent.conversation.say({ text, when: "alone" });
  await until(agent, (events) => settlements(events) === 1);
  expect(calls).toBe(0);
  expect(transcript(replay(agent.events)).at(-1)).toStartWith("assistant: error bad_request:");
});

/** Run exactly the same conversation contract against each implementation. */
const AGENTS = [
  ["pi", withPi],
  ["the host without pi", withoutPi],
  ["the native harness controller", withNative],
] as const;

// spec: DMN-1723
test("what is said alone is taken, shows as the user's message and settles once", async () => {
  for (const [name, open] of AGENTS) {
    const agent = await open();

    const taken = await agent.conversation.say({ text: "one", when: "alone" });

    expect(typeof taken.promptId, name).toBe("string");
    await until(agent, (events) => settlements(events) === 1);
    expect(said(agent.events), name).toEqual(["one"]);
  }
}, 60_000);

// spec: DMN-1723
test("what is said for the running turn only is refused when none runs, and shows nothing", async () => {
  for (const [name, open] of AGENTS) {
    const agent = await open();

    expect(await refusal(agent.conversation.say({ text: "one", when: "into-turn" })), name).toBe("conflict");

    // An agent that answers a stop has taken every request before it: no turn started for the refused one.
    expect(await agent.conversation.stop(null), name).toEqual({ soon: [], after: [] });
    expect(
      agent.events.filter((event) => pi(event)?.type === "agent_start"),
      name,
    ).toEqual([]);
    expect([said(agent.events), settlements(agent.events)], name).toEqual([[], 0]);
  }
}, 60_000);

// spec: DMN-1723
test("while a turn runs, what is said alone is refused; a stop settles the turn and gives back what waited", async () => {
  for (const [name, open] of AGENTS) {
    const agent = await open();
    await agent.conversation.say({ text: agent.opening, when: "alone" });
    await until(agent, (events) => events.some((event) => pi(event)?.type === "agent_start"));

    expect(await refusal(agent.conversation.say({ text: "two", when: "alone" })), name).toBe("omp_error");
    await agent.conversation.say({ text: "three", when: "after" });
    // An agent may end what its turn waits on before it answers the stop.
    const stopping = agent.conversation.stop(null);
    agent.release();
    const withdrawn = await stopping;

    expect(withdrawn, name).toEqual({ soon: [], after: [{ text: "three" }] });
    await until(agent, (events) => settlements(events) === 1);
    expect(said(agent.events), name).not.toContain("two");
    expect(said(agent.events), name).not.toContain("three");
    // No turn runs now: the agent takes what is said alone again, and that turn settles too.
    await agent.conversation.say({ text: "four", when: "alone" });
    await until(agent, (events) => settlements(events) === 2);
    expect(said(agent.events).at(-1), name).toBe("four");
  }
}, 120_000);
