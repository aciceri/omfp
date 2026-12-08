/** Claude speech commands are opt-in and audio belongs to the originating live session (DMN-1606). */
import { expect, test } from "bun:test";
import { ClaudeCall, claudeSpeechText, spokenPrompt } from "../../src/live/claude-call.ts";
import type { ClaudeWireEvent, ClaudeWireRequest } from "../../src/live/claude-wire.ts";

// spec: DMN-1606
test("keeps ordinary dictated text intact and refuses CLI commands", () => {
  expect(spokenPrompt("Please inspect the output.")).toBe("Please inspect the output.");
  expect(spokenPrompt(" /reload")).toBeUndefined();
  expect(spokenPrompt("!pwd")).toBeUndefined();
  expect(spokenPrompt("    ")).toBeUndefined();
});

// spec: DMN-1606
test("only accepts short, explicit tool text for speech", () => {
  expect(claudeSpeechText("  I'll check it.  ")).toBe("I'll check it.");
  expect(claudeSpeechText(" ")).toBeUndefined();
  expect(claudeSpeechText("a".repeat(601))).toBeUndefined();
  expect(claudeSpeechText({ text: "not a string" })).toBeUndefined();
});

// spec: DMN-1606, DMN-1607
test("local silence finishes a nonempty dictation without a provider endpoint, and only explicit speech reaches TTS", async () => {
  const requests: ClaudeWireRequest[] = [];
  const prompts: string[] = [];
  const changed: string[] = [];
  const ready = Promise.withResolvers<void>();
  const spoken = Promise.withResolvers<void>();
  let tick: (() => Promise<void>) | undefined;
  let next: ClaudeWireEvent[] = [];
  const options = {
    browser: {
      open: async () => {},
      ensure: async () => {},
      login: async () => {},
      close: async () => {},
      async eval<T>(source: string): Promise<T> {
        const request = JSON.parse(source.slice(source.lastIndexOf(")({") + 2, -1)) as ClaudeWireRequest;
        requests.push(request);
        if (request.op === "tts-finish") spoken.resolve();
        return { events: request.op === "poll" ? next.splice(0) : [] } as T;
      },
    },
    orgId: "org",
    chatId: "chat",
    owner: { client: "window", window: 12 },
    contextEnd: 0,
    settled: true,
    async prompt(text: string) {
      prompts.push(text);
      ready.resolve();
      return { agentInvoked: true };
    },
    changed() {
      changed.push("changed");
    },
    ended(error?: string) {
      expect(error).toBeUndefined();
    },
    schedulePoll(poll: () => Promise<void>) {
      tick = poll;
      return () => {
        tick = undefined;
      };
    },
  };
  const call = new ClaudeCall(options);
  async function poll(...events: ClaudeWireEvent[]) {
    next = events;
    if (!tick) throw new Error("poll not scheduled");
    await tick();
  }
  await call.open();
  await poll({ type: "open" });
  const silence = Buffer.alloc(2730).toString("base64");
  const sound = Buffer.alloc(2730, 0x10).toString("base64");
  const feed = async (count: number, packet = silence) => {
    for (let i = 0; i < count; i++) await call.audio(packet);
  };
  const finishCount = () => requests.filter((request) => request.op === "stt-finish").length;
  await feed(20);
  expect(finishCount()).toBe(0);
  await feed(1, sound);
  await poll({ type: "transcript", text: "Look at the" });
  expect(call.session.transcript.at(-1)).toMatchObject({ text: "Look at the", final: false });
  expect(changed.length).toBeGreaterThan(0);
  await feed(12);
  await feed(1, sound);
  await feed(17);
  expect(finishCount()).toBe(0);
  await feed(2);
  expect(finishCount()).toBe(1);
  expect(prompts).toEqual([]);
  await poll({ type: "transcript", text: "Look at the tests." }, { type: "end", outcome: "ok" });
  await ready.promise;
  expect(prompts).toEqual(["Look at the tests."]);
  expect(call.session.transcript.at(-1)).toMatchObject({ text: "Look at the tests.", final: true });
  expect(requests.some((request) => request.op === "tts-text")).toBe(false);
  expect(call.speak("I'll check the tests.")).toBe(true);
  await spoken.promise;
  expect(requests.filter((request) => request.op === "tts-text")).toMatchObject([{ text: "I'll check the tests." }]);
  await poll({ type: "audio", audio: "AQI=" }, { type: "end", audioSentMs: 20 });
  expect(call.playback()).toEqual([{ type: "audio", audio: "AQI=" }, { type: "end" }]);
  await call.played();
  call.stop();
  expect(call.speak("After stop")).toBe(false);
});
