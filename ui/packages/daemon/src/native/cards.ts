/**
 * A native tool call is one card in its own thread, including when the called tool starts an agent (DMN-1776).
 * The harness owns its children. The journal stores a public name and result status, never a child's prompt,
 * arguments or private messages. Local IDs keep repeated vendor IDs in different turns distinct. Keep
 * only unfinished calls in the live map. Tool and message completions share one turn's index (DMN-2115).
 */
import type { HarnessIdentity } from "@omfp/protocol";
import type { Turn } from "./conversation.ts";
import { installations } from "./installations.ts";
import type { Invocation } from "./pipe.ts";
import { lost } from "./requests.ts";
import { NativeIds } from "./temporary.ts";

type Call = Readonly<{ id: string; name: string; type: "toolCall" }>;
type Outcome = "completed" | "failed" | "interrupted" | "declined" | "unknown";

export class Cards {
  readonly #open = new Map<string, Call>();
  readonly #completed = new NativeIds();
  constructor(
    private readonly provider: HarnessIdentity["kind"],
    private readonly turn: Turn,
  ) {}

  hasCompleted(key: string) {
    return this.#completed.has(key);
  }

  /** Codex uses the same item IDs for message notifications and late text deltas. */
  completeMessage(key: string) {
    return this.#completed.add(key);
  }

  /** Some harnesses stream tools independently of assistant messages. Keep the matching call in cold history. */
  announce(key: string, name: string, command?: string) {
    const call = this.start(key, name, command);
    if (call)
      this.turn.emit({
        type: "message_end",
        message: {
          role: "assistant",
          provider: this.provider,
          timestamp: Date.now(),
          content: [call],
          stopReason: "toolUse",
        },
      });
  }

  start(key: string, name: string, command?: string) {
    if (!key || key.length > 1024) throw lost("tool identity");
    if (this.#open.has(key) || this.hasCompleted(key)) return;
    const id = crypto.randomUUID();
    const label = /^[a-zA-Z0-9_.-]{1,256}$/.test(name) ? name : "tool";
    const call: Call = Object.freeze({ type: "toolCall", id, name: `${this.provider}.${label}` });
    this.#open.set(key, call);
    this.turn.emit({
      type: "tool_execution_start",
      toolName: call.name,
      toolCallId: id,
      ...(command !== undefined && { args: { command } }),
    });
    return call;
  }

  /** True only when this status completed a still-open, announced tool. */
  finish(key: string, status: Outcome, liveOutput?: string): boolean {
    const call = this.#open.get(key);
    if (!call) return false;
    this.#completed.add(key);
    this.#open.delete(key);
    this.#result(call, status, liveOutput);
    return true;
  }

  #result(call: Call, status: Outcome, liveOutput?: string) {
    const common = { toolName: call.name, toolCallId: call.id, isError: status !== "completed" };
    const text = status === "unknown" ? "No final tool result was received. Inspect the native session." : status;
    const show = status !== "unknown" && installations[this.provider].showResult(call.name);
    this.turn.emit({
      type: "tool_execution_end",
      ...common,
      result: {
        content: [{ type: "text", text: show ? (liveOutput ?? text) : text }],
      },
    });
    this.turn.emit({
      type: "message_end",
      message: { role: "toolResult", ...common, content: [{ type: "text", text }], timestamp: Date.now() },
    });
  }
  async close(waitForDelivery: Invocation["waitForDelivery"]) {
    this.#completed.close();
    try {
      // No more input frames will arrive to pace these journal writes (DMN-2119).
      for (const call of this.#open.values()) {
        this.#result(call, "unknown");
        const pause = waitForDelivery?.();
        if (pause) await pause;
      }
    } finally {
      this.#open.clear();
    }
  }
}
