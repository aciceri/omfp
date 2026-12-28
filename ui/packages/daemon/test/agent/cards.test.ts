// Lifetime of live native calls and late duplicates across all adapters (DMN-1776, DMN-2115).
import { expect, test } from "bun:test";
import { Cards } from "../../src/native/cards.ts";
import type { Turn } from "../../src/native/conversation.ts";

function track() {
  const ended = new Map<string, boolean>();
  const turn: Turn = {
    signal: new AbortController().signal,
    accepted: true,
    accept() {},
    emit(event) {
      if (event.type !== "tool_execution_end") return;
      expect(ended.has(event.toolCallId)).toBe(false);
      ended.set(event.toolCallId, event.isError);
    },
  };
  return { turn, ended };
}

// spec: DMN-1776, DMN-2115
test.each(["codex", "claude", "antigravity"] as const)(
  "%s pairs overlapping calls with reverse and missing results",
  (provider) => {
    const { turn, ended } = track();
    const cards = new Cards(provider, turn);
    const open: string[] = [];
    try {
      expect(() => cards.start("", "read")).toThrow();
      expect(() => cards.start("x".repeat(1025), "read")).toThrow();
      for (let i = 0; i < 4200; ++i) {
        const call = cards.start(String(i), "read");
        if (!call) throw new Error("A distinct native call must get its own card.");
        open.push(call.id);
      }
      for (let i = open.length - 1; i > 0; --i) {
        expect(cards.start(String(i), "duplicate")).toBeUndefined();
        expect(cards.finish(String(i), "completed")).toBe(true);
        expect(cards.finish(String(i), "failed")).toBe(false);
        expect(ended.get(open[i] ?? "")).toBe(false);
      }
      expect(cards.start("4199", "late")).toBeUndefined();
    } finally {
      cards.close();
    }
    expect(ended.size).toBe(open.length);
    expect(ended.get(open[0] ?? "")).toBe(true);
  },
);
