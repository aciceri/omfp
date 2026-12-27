/**
 * A native tool call is one card in its own thread, including when the called tool starts an agent (DMN-1776).
 * The harness owns its children. The journal stores a public name and result status, never a child's prompt,
 * arguments or private messages. Local IDs keep repeated vendor IDs in different turns distinct.
 */
import type { HarnessIdentity } from "@omfp/protocol";
import type { Turn } from "./conversation.ts";
import { installations } from "./installations.ts";
import { lost } from "./requests.ts";

type Call = Readonly<{ id: string; name: string; type: "toolCall" }>;
type Outcome = "completed" | "failed" | "interrupted" | "declined" | "unknown";

export class Cards {
  readonly #seen = new Map<string, Call | null>();
  constructor(
    private readonly provider: HarnessIdentity["kind"],
    private readonly turn: Turn,
  ) {}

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
    if (this.#seen.has(key)) return;
    if (!key || key.length > 1024 || this.#seen.size >= 4096) throw lost("tool identity or count limit");
    const id = crypto.randomUUID();
    const label = /^[a-zA-Z0-9_.-]{1,256}$/.test(name) ? name : "tool";
    const call: Call = Object.freeze({ type: "toolCall", id, name: `${this.provider}.${label}` });
    this.#seen.set(key, call);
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
    const call = this.#seen.get(key);
    if (!call) return false;
    this.#seen.set(key, null);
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
    return true;
  }
  close() {
    for (const [key, call] of this.#seen) if (call) this.finish(key, "unknown");
  }
}
