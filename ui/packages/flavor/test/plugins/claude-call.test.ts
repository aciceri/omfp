/** Claude speech commands are opt-in and audio belongs to the originating live session (DMN-1606). */
import { expect, test } from "bun:test";
import { ClaudeCall, claudeSpeechText, spokenPrompt } from "../../src/live/claude-call.ts";
import type { ClaudeWireEvent, ClaudeWireRequest } from "../../src/live/claude-wire.ts";
import type { VoiceRouterDeps } from "../../src/live/voice-router.ts";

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

// spec: DMN-1606, DMN-1612
test("local silence finishes a nonempty dictation without a provider endpoint, and only explicit speech reaches TTS", async () => {
  const requests: ClaudeWireRequest[] = [];
  const prompts: string[] = [];
  const changed: string[] = [];
  const ready = Promise.withResolvers<void>();
  const spoken = Promise.withResolvers<void>();
  let tick: (() => Promise<void>) | undefined;
  let next: ClaudeWireEvent[] = [];
  const options = {
    wire: {
      request(request: ClaudeWireRequest) {
        requests.push(request);
        if (request.op === "tts-finish") spoken.resolve();
        return { events: request.op === "poll" ? next.splice(0) : [] };
      },
    },
    orgId: "org",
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
  await feed(8);
  await feed(1, sound);
  await feed(11);
  expect(finishCount()).toBe(0);
  await feed(1);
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

function routedCall(
  stream: VoiceRouterDeps["stream"],
  revise?: VoiceRouterDeps["revise"],
  search?: VoiceRouterDeps["search"],
  wireEvents?: (request: ClaudeWireRequest) => ClaudeWireEvent[] | undefined,
) {
  const requests: ClaudeWireRequest[] = [];
  const prompts: string[] = [];
  const ended: Array<string | undefined> = [];
  const stopped = Promise.withResolvers<void>();
  const firstSpeech = Promise.withResolvers<void>();
  const secondSpeech = Promise.withResolvers<void>();
  let completedSpeech = 0;
  const listeningAgain = Promise.withResolvers<void>();
  const admitted = Promise.withResolvers<void>();
  const admitReply = Promise.withResolvers<{ agentInvoked: boolean }>();
  let tick: (() => Promise<void>) | undefined;
  const streams = new Map<string, "stt" | "tts" | "warm">();
  const namedSpeech = new Map<string, () => void>();
  let next: ClaudeWireEvent[] = [];
  const call = new ClaudeCall({
    router: { stream, ...(search ? { search } : {}) },
    ...(revise === undefined ? {} : { revise }),
    wire: {
      request(request) {
        requests.push(request);
        if (request.op === "tts-finish") {
          if (++completedSpeech === 1) firstSpeech.resolve();
          else secondSpeech.resolve();
        }
        if (request.op === "tts-text") {
          streams.set(request.id, "tts");
          namedSpeech.get(request.text)?.();
        }
        if (request.op === "tts-open") streams.set(request.id, "warm");
        if (request.op === "stt-open") {
          streams.set(request.id, "stt");
          if (requests.filter((item) => item.op === "stt-open").length > 1) listeningAgain.resolve();
        }
        const injected = wireEvents?.(request);
        if (injected !== undefined) return { events: injected };
        if (request.op !== "poll" || streams.get(request.id) === "warm") return { events: [] };
        const tts = streams.get(request.id) === "tts";
        const isSpeech = (event: ClaudeWireEvent) =>
          event.type === "audio" || (event.type === "end" && "audioSentMs" in event);
        const events = next.filter((event) => isSpeech(event) === tts);
        next = next.filter((event) => isSpeech(event) !== tts);
        return { events };
      },
    },
    orgId: "org",
    owner: { client: "window", window: 12 },
    contextEnd: 0,
    settled: true,
    prompt(text) {
      prompts.push(text);
      admitted.resolve();
      return admitReply.promise;
    },
    changed() {},
    ended(error) {
      ended.push(error);
      stopped.resolve();
    },
    schedulePoll(poll) {
      tick = poll;
      return () => {
        tick = undefined;
      };
    },
  });
  async function poll(...events: ClaudeWireEvent[]) {
    next = events;
    if (!tick) throw new Error("poll not scheduled");
    await tick();
  }
  async function dictate(text: string) {
    if (!tick) await call.open();
    await poll({ type: "open" }, { type: "transcript", text: "Partial" });
    call.finish();
    await poll({ type: "transcript", text }, { type: "end", outcome: "ok" });
  }
  function waitForSpeech(text: string): Promise<void> {
    if (requests.some((request) => request.op === "tts-text" && request.text === text)) return Promise.resolve();
    const pending = Promise.withResolvers<void>();
    namedSpeech.set(text, pending.resolve);
    return pending.promise;
  }
  return {
    call,
    dictate,
    waitForSpeech,
    poll,
    requests,
    prompts,
    ended,
    stopped: stopped.promise,
    firstSpeech: firstSpeech.promise,
    secondSpeech: secondSpeech.promise,
    listeningAgain: listeningAgain.promise,
    admitted: admitted.promise,
    admitReply,
    opens: () => requests.filter((request) => request.op === "stt-open").length,
    spoken: () => requests.flatMap((request) => (request.op === "tts-text" ? [request.text] : [])),
  };
}

// spec: DMN-1627, DMN-1617, DMN-1626, DMN-1634
test("preopens without sending text, then streams one reply on the same socket", async () => {
  const startReply = Promise.withResolvers<void>();
  const finishRoute = Promise.withResolvers<void>();
  const received: string[] = [];
  const rig = routedCall(async function* (request) {
    received.push(request.utterance);
    await startReply.promise;
    yield { type: "text", delta: "Here’s a quick answer." };
    yield { type: "text", delta: " Another sentence." };
    await finishRoute.promise;
    yield { type: "text", delta: " And a final phrase" };
  });
  try {
    await rig.dictate("A quick question?");
    expect(rig.prompts).toEqual([]);
    expect(received).toEqual(["A quick question?"]);
    const synthesis = () => rig.requests.filter((request) => request.op.startsWith("tts-"));
    expect(synthesis().map(({ op }) => op)).toEqual(["tts-open"]);
    expect(rig.call.session.phase).toBe("working");
    expect(rig.call.session.dictationReady).toBe(false);
    const id = synthesis()[0]?.id;
    if (!id) throw new Error("synthesis did not start");
    // No open event: the first text may already be buffered by the wire during the handshake.
    startReply.resolve();
    await rig.waitForSpeech(" Another sentence.");
    const beforeEof: ClaudeWireRequest[] = [
      { op: "tts-open", id, orgId: "org" },
      { op: "tts-text", id, text: "Here’s a quick answer." },
      { op: "tts-text", id, text: " Another sentence." },
    ];
    expect(synthesis()).toEqual(beforeEof);
    await rig.poll({ type: "audio", audio: "AQI=" });
    expect(rig.call.playback()).toEqual([{ type: "audio", audio: "AQI=" }]);
    expect(rig.opens()).toBe(1);
    finishRoute.resolve();
    await rig.firstSpeech;
    expect(synthesis()).toEqual([
      ...beforeEof,
      { op: "tts-text", id, text: " And a final phrase" },
      { op: "tts-finish", id },
    ]);
    await rig.poll({ type: "end", audioSentMs: 20 });
    expect(rig.call.playback()).toEqual([{ type: "end" }]);
    expect(rig.call.session.transcript.at(-1)).toMatchObject({
      text: "Here’s a quick answer. Another sentence. And a final phrase",
      final: true,
    });
    expect(rig.opens()).toBe(1);
    await rig.call.played();
    expect(rig.opens()).toBe(2);
    const ids = rig.requests.flatMap((request) => (request.op === "stt-open" ? [request.chatId] : []));
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    expect(rig.requests.find((request) => request.op === "tts-open")).not.toHaveProperty("chatId");
  } finally {
    startReply.resolve();
    finishRoute.resolve();
    rig.call.stop();
  }
});

// spec: DMN-1634
test("standalone speech does not wait for or consume a routing turn's unopened socket", async () => {
  const release = Promise.withResolvers<void>();
  const rig = routedCall(async function* () {
    await release.promise;
    yield { type: "text", delta: "Routed reply." };
  });
  try {
    await rig.dictate("A dictated turn.");
    const warm = rig.requests.find(({ op }) => op === "tts-open")?.id;
    if (!warm) throw new Error("synthesis did not preopen");
    expect(rig.call.speak("Independent progress report.")).toBe(true);
    await rig.firstSpeech;
    const report = rig.requests.find(({ op }) => op === "tts-text")?.id;
    if (!report) throw new Error("standalone speech did not start");
    expect(report).not.toBe(warm);
    await rig.poll({ type: "end", audioSentMs: 20 });
    expect(rig.call.playback()).toEqual([{ type: "end" }]);
    await rig.call.played();
    release.resolve();
    await rig.secondSpeech;
    expect(rig.requests.filter(({ op }) => op === "tts-text")).toEqual([
      { op: "tts-text", id: report, text: "Independent progress report." },
      { op: "tts-text", id: warm, text: "Routed reply." },
    ]);
  } finally {
    release.resolve();
    rig.call.stop();
  }
});

// spec: DMN-1634
test.each(["interrupt", "stop", "end", "fail"] as const)("cancels unused preopening on %s", async (exit) => {
  const release = Promise.withResolvers<void>();
  const rig = routedCall(async function* () {
    await release.promise;
    if (exit === "fail") throw new Error("Private provider failure details");
    if (exit !== "end") yield { type: "text", delta: "Late reply." };
  });
  try {
    await rig.dictate("A dictated turn.");
    const id = rig.requests.find(({ op }) => op === "tts-open")?.id;
    if (!id) throw new Error("synthesis did not preopen");
    if (exit === "stop") rig.call.stop();
    if (exit === "interrupt") rig.call.interrupt();
    release.resolve();
    if (exit === "fail") await rig.firstSpeech;
    if (exit === "end" || exit === "interrupt") await rig.listeningAgain;
    expect(rig.requests.filter((request) => request.id === id && request.op.startsWith("tts-"))).toEqual([
      { op: "tts-open", id, orgId: "org" },
      { op: "tts-cancel", id },
    ]);
    expect(rig.spoken()).toEqual(exit === "fail" ? ["I couldn't route that request."] : []);
  } finally {
    release.resolve();
    rig.call.stop();
  }
});

// spec: DMN-1634
test.each(["tts-open", "poll", "tts-text"] as const)(
  "preopening handles failure on %s without duplicate text",
  async (failure) => {
    let firstId: string | undefined;
    const rig = routedCall(
      async function* () {
        yield { type: "text", delta: "Reply." };
      },
      undefined,
      undefined,
      (request) => {
        if (request.op === "tts-open") firstId ??= request.id;
        if (request.id === firstId && request.op === failure) return [{ type: "error", message: "Wire failed" }];
        return undefined;
      },
    );
    try {
      await rig.dictate("A dictated turn.");
      if (failure === "tts-text") {
        await rig.stopped;
        expect(rig.ended).toEqual(["Wire failed"]);
      } else await rig.firstSpeech;
      const opens = rig.requests.filter(({ op }) => op === "tts-open");
      const writes = rig.requests.filter(({ op }) => op === "tts-text");
      expect(opens).toHaveLength(failure === "tts-text" ? 1 : 2);
      const replyId = opens.at(-1)?.id;
      if (!replyId || !firstId) throw new Error("synthesis did not start");
      expect(writes).toEqual([{ op: "tts-text", id: replyId, text: "Reply." }]);
      expect(rig.requests).toContainEqual({ op: "tts-cancel", id: firstId });
    } finally {
      rig.call.stop();
    }
  },
);

// spec: DMN-1630
test("recalls finalized call speech and lookup outcomes across turns, but not across calls", async () => {
  const followup = Promise.withResolvers<Parameters<VoiceRouterDeps["stream"]>[0]>();
  const fresh = Promise.withResolvers<Parameters<VoiceRouterDeps["stream"]>[0]>();
  const queries: string[] = [];
  const rig = routedCall(
    async function* (request) {
      switch (request.utterance) {
        case "What was yesterday's result?":
          if (request.allowSearch) yield { type: "search", query: "Yesterday's result" };
          else yield { type: "text", delta: "They won." };
          break;
        case "What about today's match?":
          if (request.allowSearch) yield { type: "search", query: "Today's result" };
          else yield { type: "text", delta: "I couldn't verify today's result." };
          break;
        default:
          followup.resolve(request);
      }
    },
    undefined,
    async (query) => {
      queries.push(query);
      if (queries.length > 1) throw new Error("private provider details");
      return "Score: 2–1";
    },
  );
  const newCall = routedCall(async function* (request) {
    fresh.resolve(request);
    yield { type: "text", delta: "What should I try?" };
  });
  async function completeSpeech() {
    await rig.poll({ type: "end", audioSentMs: 20 });
    expect(rig.call.playback()).toEqual([{ type: "end" }]);
    await rig.call.played();
  }
  try {
    rig.call.threadInput("Unrelated main-thread text");
    await rig.dictate("What was yesterday's result?");
    await rig.firstSpeech;
    await completeSpeech();
    await rig.dictate("What about today's match?");
    await rig.secondSpeech;
    await completeSpeech();
    await rig.dictate("Provaci lo stesso.");
    expect(await followup.promise).toEqual({
      utterance: "Provaci lo stesso.",
      allowSearch: true,
      recentSearch: "Today's result",
      conversation: [
        { role: "user", text: "What was yesterday's result?" },
        { role: "lookup", query: "Yesterday's result", result: "Score: 2–1" },
        { role: "assistant", text: "They won." },
        { role: "user", text: "What about today's match?" },
        { role: "lookup", query: "Today's result", result: null },
        { role: "assistant", text: "I couldn't verify today's result." },
      ],
    });
    expect(queries).toEqual(["Yesterday's result", "Today's result"]);
    expect(rig.prompts).toEqual([]);
    rig.call.stop();
    expect(rig.call.session.transcript).toEqual([]);
    await newCall.dictate("Provaci lo stesso.");
    expect(await fresh.promise).toEqual({ utterance: "Provaci lo stesso.", allowSearch: false });
  } finally {
    rig.call.stop();
    newCall.call.stop();
  }
});

// spec: DMN-1617
test("delegates the original text once and only speaks explicit progress from the matching input", async () => {
  const utterance = "  Please update the notes.  ";
  const rig = routedCall(async function* () {
    yield { type: "delegate", spoken: "I’ll check the notes." };
  });
  try {
    await rig.dictate(utterance);
    await rig.admitted;
    expect(rig.prompts).toEqual([utterance]);
    rig.call.settled(false);
    expect(rig.call.speakFromThread("Not matched yet")).toBe(false);
    rig.call.threadInput(utterance);
    expect(rig.call.speakFromThread("I’m checking the notes.")).toBe(true);
    rig.call.threadInput("An unrelated prompt");
    expect(rig.call.speakFromThread("Do not read this out")).toBe(false);
    rig.call.threadInput(utterance);
    expect(rig.call.speakFromThread("Do not bind a second run")).toBe(false);
    rig.admitReply.resolve({ agentInvoked: true });
    rig.call.settled(true);
    await rig.firstSpeech;
    await rig.poll({ type: "end", audioSentMs: 20 });
    expect(rig.call.playback()).toEqual([{ type: "end" }]);
    await rig.call.played();
    expect(rig.opens()).toBe(2);
    await rig.poll({ type: "end", audioSentMs: 20 });
    expect(rig.call.playback()).toEqual([{ type: "end" }]);
    expect(rig.opens()).toBe(2);
    await rig.call.played();
    expect(rig.opens()).toBe(3);
    expect(rig.spoken()).toEqual(["I’ll check the notes.", "I’m checking the notes."]);
    const writes = rig.requests.filter((request) => request.op === "tts-text");
    expect(new Set(writes.map(({ id }) => id)).size).toBe(2);
    expect(rig.prompts).toEqual([utterance]);
  } finally {
    rig.admitReply.resolve({ agentInvoked: true });
    rig.call.stop();
  }
});

// spec: DMN-1617
test("does not delegate if the thread becomes busy while the router is deciding", async () => {
  const decide = Promise.withResolvers<void>();
  const rig = routedCall(async function* () {
    await decide.promise;
    yield { type: "delegate" };
  });
  try {
    await rig.dictate("A dictated turn.");
    expect(rig.prompts).toEqual([]);
    rig.call.settled(false);
    rig.call.threadInput("An independent prompt");
    decide.resolve();
    await rig.firstSpeech;
    await rig.poll({ type: "end", audioSentMs: 20 });
    rig.call.playback();
    await rig.call.played();
    expect(rig.spoken().at(-1)).toBe("I couldn't route that request.");
    expect(rig.prompts).toEqual([]);
    expect(rig.call.speakFromThread("Unrelated speech")).toBe(false);
    expect(rig.opens()).toBe(1);
  } finally {
    decide.resolve();
    rig.call.stop();
  }
});

// spec: DMN-1620, DMN-1621
test("keeps Dictate writable during bound speech, interrupts queued audio, and steers only final dictation", async () => {
  const revised = Promise.withResolvers<string>();
  const rig = routedCall(
    async function* (request) {
      yield { type: request.working ? "revise" : "delegate", spoken: "I’ll check the file." };
    },
    (text) => revised.resolve(text),
  );
  const task = "Please update the notes.";
  try {
    await rig.dictate(task);
    await rig.admitted;
    await rig.firstSpeech;
    rig.call.settled(false);
    rig.call.threadInput(task);
    rig.admitReply.resolve({ agentInvoked: true });
    await rig.listeningAgain;
    await rig.poll({ type: "open" });
    expect(rig.call.session.phase).toBe("speaking");
    expect(rig.call.session.dictationReady).toBe(true);
    expect(rig.call.speakFromThread("I’m reading the notes.")).toBe(true);
    await rig.call.audio("AQI=");
    expect(rig.requests.at(-1)?.op).toBe("stt-audio");
    await rig.poll({ type: "audio", audio: "AQI=" });
    rig.call.interrupt();
    expect(rig.requests.at(-1)?.op).toBe("tts-cancel");
    expect(rig.call.playback()).toEqual([]);
    expect(rig.call.session.dictationReady).toBe(true);
    await rig.call.played();
    expect(rig.opens()).toBe(2);
    await rig.poll({ type: "transcript", text: "Not that" });
    rig.call.finish();
    expect(rig.call.session.dictationReady).toBe(false);
    await rig.poll({ type: "transcript", text: "  Check the other file instead.  " }, { type: "end", outcome: "ok" });
    const revision = await revised.promise;
    expect(revision).toBe("  Check the other file instead.  ");
    rig.call.threadInput(revision);
    expect(rig.call.speakFromThread("I’m checking the other file.")).toBe(true);
    expect(rig.prompts).toEqual([task]);
    expect(rig.spoken()).not.toContain("I’m reading the notes.");
  } finally {
    rig.admitReply.resolve({ agentInvoked: true });
    rig.call.stop();
  }
});

// spec: DMN-1620
test("status uses a truthful default or the latest explicit report without touching the thread", async () => {
  const task = "Please update the notes.";
  const report = "I’m checking the notes.";
  const rig = routedCall(async function* (request) {
    yield { type: request.working ? "status" : "delegate", spoken: "Sto ancora controllando le note." };
  });
  try {
    await rig.dictate(task);
    await rig.admitted;
    await rig.firstSpeech;
    rig.call.settled(false);
    rig.call.threadInput(task);
    rig.admitReply.resolve({ agentInvoked: true });
    await rig.listeningAgain;
    rig.call.interrupt();
    await rig.dictate("How’s it going?");
    await rig.waitForSpeech("Sto ancora controllando le note.");
    await rig.call.mute(true);
    expect(rig.call.session.dictationReady).toBe(false);
    await rig.call.mute(false);
    expect(rig.call.speakFromThread(report)).toBe(true);
    const before = rig.spoken().length;
    rig.call.interrupt();
    await rig.dictate("What’s the update?");
    await rig.waitForSpeech(report);
    expect(rig.spoken().slice(before)).toEqual([report]);
    expect(rig.prompts).toEqual([task]);
  } finally {
    rig.admitReply.resolve({ agentInvoked: true });
    rig.call.stop();
  }
});

// spec: DMN-1620
test("canceling partial Dictate during progress speech keeps the assistant transcript finalizable", async () => {
  const task = "Please update the notes.";
  const report = "I’m checking the notes.";
  const rig = routedCall(async function* () {
    yield { type: "delegate", spoken: "I’ll check the notes." };
  });
  try {
    await rig.dictate(task);
    await rig.admitted;
    await rig.firstSpeech;
    rig.call.settled(false);
    rig.call.threadInput(task);
    rig.admitReply.resolve({ agentInvoked: true });
    await rig.listeningAgain;
    rig.call.interrupt();
    await rig.poll({ type: "open" }, { type: "transcript", text: "A partial follow-up" });
    expect(rig.call.speakFromThread(report)).toBe(true);
    await rig.waitForSpeech(report);
    await rig.call.mute(true);
    await rig.poll({ type: "end", audioSentMs: 20 });
    expect(rig.call.session.transcript.map(({ text, final }) => ({ text, final }))).toEqual([
      { text: task, final: true },
      { text: report, final: true },
    ]);
  } finally {
    rig.admitReply.resolve({ agentInvoked: true });
    rig.call.stop();
  }
});

// spec: DMN-1620
test("does not steer a turn that stopped matching while the router was deciding", async () => {
  const started = Promise.withResolvers<void>();
  const decide = Promise.withResolvers<void>();
  const revisions: string[] = [];
  const task = "Please update the notes.";
  const rig = routedCall(
    async function* (request) {
      if (!request.working) yield { type: "delegate", spoken: "I’ll check the notes." };
      else {
        started.resolve();
        await decide.promise;
        yield { type: "revise" };
      }
    },
    (text) => void revisions.push(text),
  );
  try {
    await rig.dictate(task);
    await rig.admitted;
    await rig.firstSpeech;
    rig.call.settled(false);
    rig.call.threadInput(task);
    rig.admitReply.resolve({ agentInvoked: true });
    await rig.listeningAgain;
    rig.call.interrupt();
    await rig.dictate("Check the other file instead.");
    await started.promise;
    rig.call.threadInput("An independent message");
    decide.resolve();
    await rig.waitForSpeech("I couldn't route that request.");
    expect(revisions).toEqual([]);
    expect(rig.prompts).toEqual([task]);
    expect(rig.call.session.dictationReady).toBe(false);
  } finally {
    decide.resolve();
    rig.admitReply.resolve({ agentInvoked: true });
    rig.call.stop();
  }
});

// spec: DMN-1621
test("interrupting a direct reply cancels its pending model and synthesis, discarding buffered audio", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const rig = routedCall(async function* (_request, signal) {
    try {
      yield { type: "text", delta: "Here’s a quick answer." };
      started.resolve(signal);
      await release.promise;
      yield { type: "text", delta: "This is stale." };
    } finally {
      closed.resolve();
    }
  });
  try {
    await rig.dictate("A quick question?");
    const signal = await started.promise;
    await rig.poll({ type: "audio", audio: "AQI=" });
    rig.call.interrupt();
    expect(signal.aborted).toBe(true);
    expect(rig.call.playback()).toEqual([]);
    release.resolve();
    await closed.promise;
    expect(rig.requests.filter((request) => request.op.startsWith("tts-")).map(({ op }) => op)).toEqual([
      "tts-open",
      "tts-text",
      "tts-cancel",
    ]);
    await rig.listeningAgain;
    await rig.call.played();
    await rig.poll({ type: "open" });
    expect(rig.call.session.dictationReady).toBe(true);
    expect(rig.spoken()).toEqual(["Here’s a quick answer."]);
  } finally {
    release.resolve();
    rig.call.stop();
  }
});

// spec: DMN-1617
test("stopping aborts the router and discards late output", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const rig = routedCall(async function* (_request, signal) {
    try {
      started.resolve(signal);
      await release.promise;
      yield { type: "delegate" };
    } finally {
      closed.resolve();
    }
  });
  try {
    await rig.dictate("A dictated turn.");
    expect(rig.prompts).toEqual([]);
    const signal = await started.promise;
    rig.call.stop();
    expect(signal.aborted).toBe(true);
    release.resolve();
    await closed.promise;
    expect(rig.prompts).toEqual([]);
    expect(rig.spoken()).toEqual([]);
    expect(rig.call.playback()).toEqual([]);
    expect(rig.opens()).toBe(1);
  } finally {
    release.resolve();
    rig.call.stop();
  }
});

// spec: DMN-1617
test("a router failure speaks a fixed error without falling back to the thread", async () => {
  const rig = routedCall(async function* () {
    yield { type: "text", delta: "Here’s the first sentence." };
    throw new Error("Private provider failure details");
  });
  try {
    await rig.dictate("A dictated turn.");
    expect(rig.prompts).toEqual([]);
    await rig.firstSpeech;
    expect(rig.spoken()).toEqual(["Here’s the first sentence."]);
    await rig.poll({ type: "end", audioSentMs: 20 });
    rig.call.playback();
    await rig.call.played();
    expect(rig.spoken()).toEqual(["Here’s the first sentence.", "I couldn't route that request."]);
    const writes = rig.requests.filter((request) => request.op === "tts-text");
    expect(new Set(writes.map(({ id }) => id)).size).toBe(2);
    expect(rig.ended).toEqual([]);
  } finally {
    rig.call.stop();
  }
});
