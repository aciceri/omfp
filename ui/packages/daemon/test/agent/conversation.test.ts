// The rules of a conversation (agent/conversation.ts), held to both hosts that answer it: the thread host with pi and
// a scripted model, and the tests' own host without pi. What differs is how each is brought to a turn that stays open.
// What is asked, and what must follow, is the same.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { ThreadEvent } from "@omfp/core";
import type { Conversation } from "../../src/agent/conversation.ts";
import type { Does } from "../../src/capability.ts";
import { type KernelCall, KernelMethodsForThreads, ThreadNotices } from "../../src/contracts.ts";
import { AgentMethods } from "../../src/features/agents/contract.ts";
import { type ApprovalDecision, DECIDE_METHOD } from "../../src/features/approvals.ts";
import { NativeConversation } from "../../src/native/conversation.ts";
import { RpcFailure } from "../../src/rpc.ts";
import { Host } from "../../src/supervisor.ts";
import { conversationWith, PiSandbox } from "../thread/support.ts";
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

let sandbox: PiSandbox;
const hosts: Host[] = [];

beforeEach(() => {
  sandbox = new PiSandbox();
});

afterEach(() => {
  for (const host of hosts.splice(0)) host.stop();
  sandbox.dispose();
});

/** A host of `entry` for a new thread; `evaluate` answers its agent's `omfp_eval`. */
async function hosted(entry: string, evaluate: () => Promise<unknown>): Promise<Omit<Agent, "opening" | "release">> {
  const init = sandbox.init(fileURLToPath(new URL("../fixtures/faux-eval.ts", import.meta.url)));
  const events: ThreadEvent[] = [];
  const arrived = new Signals<ThreadEvent>();
  const host = new Host(
    {
      name: "thread/conversation",
      entry: new URL(entry, import.meta.url),
      init,
      deadlineMs: 20_000,
      heartbeatMs: 20_000,
      maxRestarts: 0,
      restartWindowMs: 60_000,
    },
    {
      attach(endpoint) {
        endpoint.handle(KernelMethodsForThreads.eval, evaluate);
        endpoint.handle(KernelMethodsForThreads.call, (params) => {
          const { method } = params as KernelCall;
          if (method === AgentMethods.context) {
            const workspace = { id: init.workspaceId, name: "workspace", path: init.cwd };
            return { threadId: init.threadId, workspace, agentsFiles: [] };
          }
          return method === DECIDE_METHOD ? ({ mode: "yolo", decision: "allow" } satisfies ApprovalDecision) : null;
        });
        endpoint.onNotice(ThreadNotices.event, (payload) => {
          events.push(payload as ThreadEvent);
          arrived.push(payload as ThreadEvent);
        });
      },
    },
  );
  hosts.push(host);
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
async function until(agent: Agent, holds: (events: ThreadEvent[]) => boolean): Promise<void> {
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
    (event) => {
      events.push(event);
      arrived.push(event);
    },
  );
  return { conversation, events, next: () => arrived.next(), opening: "hang", release: gate.resolve };
}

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
