/**
 * An agent's optional operations (DMN-1726, PRT-638). Advertise only installed handlers. Discovery is for
 * presentation. Dispatch still checks the receiver and each public method enforces its own caller policy.
 */
import { isObject } from "@omfp/core";
import type { MethodName } from "@omfp/protocol";
import type { ThreadReady } from "../contracts.ts";
import { type Endpoint, RpcFailure } from "../rpc.ts";
import { Operations } from "./operations.ts";

type Operation = keyof typeof Operations;

const controls = {
  list: "thread.models",
  set: "thread.set_model",
  levels: "thread.thinking_levels",
  setThinking: "thread.set_thinking",
  queueRemove: "thread.queue.remove",
  queuePromote: "thread.queue.promote",
  compact: "thread.compact",
  tree: "thread.tree",
  navigate: "thread.navigate",
  label: "thread.label",
  commands: "thread.commands",
  bash: "thread.bash",
  servers: "thread.mcp_servers",
  reconnect: "thread.mcp_reconnect",
  cardAnswer: "card.answer",
  current: null,
  facts: null,
  title: null,
  deliver: null,
  ended: null,
  notice: null,
  recordVoiceLog: null,
} as const satisfies Record<Operation, MethodName | null>;

const names = Object.values(Operations).map(({ name }) => name);
const known = new Set(names);
export function readyWithOperations(endpoint: Endpoint, ready: ThreadReady, takesDuringTurn = false) {
  const operations = Object.freeze(names.filter((name) => endpoint.handles(name)));
  return Object.freeze({ ...ready, takesDuringTurn, operations });
}

export function offer(operations: readonly string[], takesDuringTurn = false) {
  const active = new Set(operations);
  const methods: MethodName[] = [];
  for (const key of Object.keys(controls) as Operation[]) {
    const method = controls[key];
    if (method !== null && active.has(Operations[key].name)) methods.push(method);
  }
  if (takesDuringTurn) methods.push("thread.steer");
  return Object.freeze({
    methods: Object.freeze(methods),
    supports: (name: string) => active.has(name),
    has: (key: Operation) => active.has(Operations[key].name),
    require(name: string) {
      if (known.has(name) && !active.has(name))
        throw new RpcFailure(
          "unsupported",
          `This thread's agent does not offer ${name}. Nothing changed. Choose a thread with that operation.`,
        );
    },
  });
}

export const complete = offer(names, true);

/** A managed session accepts live replies and reports its state. Its owner alone can start or change it (DMN-1771). */
export function managed(available: ReturnType<typeof offer>) {
  const keys = ["commands", "current", "facts", "cardAnswer", "ended", "notice"] as const;
  return offer(keys.filter(available.has).map((key) => Operations[key].name));
}

/** Only a legacy host with the complete contract can omit discovery. A worker can always offer less. */
export function offered(reply: unknown, initial: ReturnType<typeof offer>) {
  const invalid = () =>
    new RpcFailure(
      "internal",
      "The agent reported an invalid startup or operations outside its adapter's contract. No prompt was sent. Check the worker version.",
    );
  if (
    !isObject(reply) ||
    typeof reply.sessionId !== "string" ||
    typeof reply.sessionFile !== "string" ||
    typeof reply.resumed !== "boolean"
  )
    throw invalid();
  if (initial === complete && !("operations" in reply) && !("takesDuringTurn" in reply)) return complete;
  const { operations: list, takesDuringTurn } = reply;
  if (
    (takesDuringTurn !== undefined && typeof takesDuringTurn !== "boolean") ||
    (takesDuringTurn === true && !initial.methods.includes("thread.steer")) ||
    !Array.isArray(list) ||
    list.length > names.length
  )
    throw invalid();
  const installed = new Set<string>();
  for (const name of list) {
    if (typeof name !== "string" || installed.has(name) || !initial.supports(name)) throw invalid();
    installed.add(name);
  }
  return offer([...installed], takesDuringTurn === true);
}
