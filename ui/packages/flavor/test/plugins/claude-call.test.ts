/** Routed Claude voice calls: final dictation, delegation, and playback. */
import { expect, spyOn, test } from "bun:test";
import { ClaudeCall, spokenPrompt } from "../../src/live/claude-call.ts";
import type { ClaudeWireEvent, ClaudeWireRequest } from "../../src/live/claude-wire.ts";
import { MAX_VOICE_LINES, type VoiceMemory } from "../../src/live/voice-memory.ts";
import { VoiceCompletionRejected, type VoiceRouterDeps } from "../../src/live/voice-router.ts";

// spec: DMN-1617
test("keeps ordinary dictated text intact and refuses CLI commands", () => {
  expect(spokenPrompt("Please inspect the output.")).toBe("Please inspect the output.");
  expect(spokenPrompt(" /reload")).toBeUndefined();
  expect(spokenPrompt("!pwd")).toBeUndefined();
  expect(spokenPrompt("    ")).toBeUndefined();
});

// spec: DMN-1612, DMN-1635
test.each([
  { mode: "default", silenceMs: undefined, samples: 16_000 },
  { mode: "700 ms", silenceMs: 700, samples: 11_200 },
  { mode: "700 ms, late transcript", silenceMs: 700, samples: 11_200, lateText: true },
  { mode: "lower bound", silenceMs: 399, samples: 6_400 },
  { mode: "upper bound", silenceMs: 2_001, samples: 32_000 },
  { mode: "non-finite fallback", silenceMs: Number.NaN, samples: 16_000 },
])("local silence ($mode) finishes at $samples samples", async ({ silenceMs, samples, lateText }) => {
  const requests: ClaudeWireRequest[] = [];
  const prompts: string[] = [];
  const routed: string[] = [];
  const changed: string[] = [];
  const spoken = Promise.withResolvers<void>();
  let tick: (() => Promise<void>) | undefined;
  let next: ClaudeWireEvent[] = [];
  const options = {
    ...(silenceMs === undefined ? {} : { silenceMs }),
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
    router: {
      async *stream(request: Parameters<VoiceRouterDeps["stream"]>[0]) {
        routed.push(request.utterance);
        yield { type: "text" as const, delta: "I'll check the tests." };
      },
    },
    async prompt(text: string) {
      prompts.push(text);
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
  const sound = Buffer.alloc(2, 0x10).toString("base64");
  const feed = async (count: number) => {
    for (let remaining = count; remaining > 0; remaining -= 1_365) {
      await call.audio(Buffer.alloc(2 * Math.min(1_365, remaining)).toString("base64"));
    }
  };
  const finishCount = () => requests.filter((request) => request.op === "stt-finish").length;
  await feed(samples);
  expect(finishCount()).toBe(0);
  await call.audio(sound);
  const partial = { type: "transcript", text: "Look at the" } as const;
  if (!lateText) await poll(partial);
  await feed(samples - 1);
  await call.audio(sound);
  await feed(samples - 1);
  expect(finishCount()).toBe(0);
  await feed(1);
  if (lateText) {
    expect(finishCount()).toBe(0);
    await poll(partial);
  }
  expect(finishCount()).toBe(1);
  expect(call.session.transcript.at(-1)).toMatchObject({ text: "Look at the", final: false });
  expect(changed.length).toBeGreaterThan(0);
  expect(routed).toEqual([]);
  expect(requests.some((request) => request.op === "tts-text")).toBe(false);
  await poll({ type: "transcript", text: "Look at the tests." }, { type: "end", outcome: "ok" });
  await spoken.promise;
  expect(routed).toEqual(["Look at the tests."]);
  expect(prompts).toEqual([]);
  expect(call.session.transcript[0]).toMatchObject({ text: "Look at the tests.", final: true });
  expect(requests.filter((request) => request.op === "tts-text")).toMatchObject([{ text: "I'll check the tests." }]);
  await poll({ type: "audio", audio: "AQI=" }, { type: "end", audioSentMs: 20 });
  const turn = call.session.transcript.at(-1)?.turn;
  if (turn === undefined) throw new Error("Missing assistant transcript row");
  expect(call.playback()).toEqual([
    { type: "audio", audio: "AQI=", turn },
    { type: "end", turn, audioSentMs: 20 },
  ]);
  await call.played();
  call.stop();
});

function routedCall(
  stream: VoiceRouterDeps["stream"],
  revise?: VoiceRouterDeps["revise"],
  search?: VoiceRouterDeps["search"],
  wireEvents?: (request: ClaudeWireRequest) => ClaudeWireEvent[] | undefined,
  complete?: VoiceRouterDeps["complete"],
  memory?: { restore?: VoiceMemory; remember(snapshot: VoiceMemory): void },
  schedule?: VoiceRouterDeps["schedule"],
) {
  const requests: ClaudeWireRequest[] = [];
  const prompts: string[] = [];
  const ended: Array<string | undefined> = [];
  const activities: Array<ClaudeCall["session"]["activity"]> = [];
  const stopped = Promise.withResolvers<void>();
  const firstSpeech = Promise.withResolvers<void>();
  const secondSpeech = Promise.withResolvers<void>();
  let completedSpeech = 0;
  const listeningAgain = Promise.withResolvers<void>();
  const thirdDictation = Promise.withResolvers<void>();
  const admitted = Promise.withResolvers<void>();
  const admitReply = Promise.withResolvers<{ agentInvoked: boolean }>();
  let tick: (() => Promise<void>) | undefined;
  const streams = new Map<string, "stt" | "tts" | "warm">();
  const namedSpeech = new Map<string, () => void>();
  let next: ClaudeWireEvent[] = [];
  const call = new ClaudeCall({
    router: {
      stream,
      ...(search ? { search } : {}),
      ...(complete ? { complete } : {}),
      ...(schedule ? { schedule } : {}),
    },
    ...(revise === undefined ? {} : { revise }),
    ...(memory === undefined ? {} : { memory }),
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
          const count = requests.filter((item) => item.op === "stt-open").length;
          if (count === 2) listeningAgain.resolve();
          if (count === 3) thirdDictation.resolve();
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
    changed() {
      activities.push(call.session.activity);
    },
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
    activities,
    stopped: stopped.promise,
    firstSpeech: firstSpeech.promise,
    secondSpeech: secondSpeech.promise,
    listeningAgain: listeningAgain.promise,
    thirdDictation: thirdDictation.promise,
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
    expect(rig.call.playback()).toMatchObject([{ type: "audio", audio: "AQI=" }]);
    expect(rig.opens()).toBe(1);
    finishRoute.resolve();
    await rig.firstSpeech;
    expect(synthesis()).toEqual([
      ...beforeEof,
      { op: "tts-text", id, text: " And a final phrase" },
      { op: "tts-finish", id },
    ]);
    await rig.poll({ type: "end", audioSentMs: 20 });
    expect(rig.call.playback()).toMatchObject([{ type: "end" }]);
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
    expect(rig.spoken()).toEqual(exit === "fail" ? ["Non sono riuscito a gestire la richiesta."] : []);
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
test("recalls finalized speech and lookup outcomes across turns, separate from a fresh thread", async () => {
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
    await rig.poll({ type: "audio", audio: "AQI=" }, { type: "end", audioSentMs: 20 });
    expect(rig.call.playback()).toMatchObject([{ type: "audio" }, { type: "end" }]);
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
        { role: "lookup", query: "Yesterday's result", result: "A public lookup returned evidence." },
        { role: "assistant", text: "They won." },
        { role: "user", text: "What about today's match?" },
        { role: "lookup", query: "Today's result", result: null },
        { role: "assistant", text: "I couldn't verify today's result." },
      ],
    });
    expect(queries).toEqual(["Yesterday's result", "Today's result"]);
    expect(rig.call.session.voiceAction).toBe(2);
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

// spec: DMN-1640
test("reopens a finalized transcript and lookup outcomes without replay, partial text, or reused turn IDs", async () => {
  let snapshot: VoiceMemory | undefined;
  const old = routedCall(
    async function* (request) {
      if (request.allowSearch) yield { type: "search", query: "Milan result" };
      else yield { type: "text", delta: "Milan won." };
    },
    undefined,
    async () => "provider payload not to persist",
    undefined,
    undefined,
    {
      remember(value) {
        snapshot = value;
      },
    },
  );
  let reopened: ReturnType<typeof routedCall> | undefined;
  try {
    await old.dictate("How did Milan do?");
    await old.firstSpeech;
    await old.poll({ type: "audio", audio: "AQI=" }, { type: "end", audioSentMs: 20 });
    expect(old.call.playback()).toMatchObject([{ type: "audio" }, { type: "end" }]);
    await old.call.played();
    const finalized = old.call.session.transcript;
    await old.poll({ type: "open" }, { type: "transcript", text: "Unfinished speech" });
    expect(old.call.session.transcript.at(-1)?.final).toBe(false);
    old.call.stop();
    if (!snapshot) throw new Error("No finalized snapshot");
    expect(JSON.stringify(snapshot)).not.toContain("Unfinished speech");
    expect(JSON.stringify(snapshot)).not.toContain("provider payload not to persist");
    const classified = Promise.withResolvers<Parameters<VoiceRouterDeps["stream"]>[0]>();
    reopened = routedCall(
      async function* (request) {
        classified.resolve(request);
        yield { type: "text", delta: "I remember the team." };
      },
      undefined,
      undefined,
      undefined,
      undefined,
      { restore: snapshot, remember() {} },
    );
    await reopened.call.open();
    expect(reopened.call.session.transcript).toEqual(finalized);
    expect(reopened.call.playback()).toEqual([]);
    expect(reopened.spoken()).toEqual([]);
    expect(reopened.prompts).toEqual([]);
    await reopened.dictate("And what about them tomorrow?");
    expect(await classified.promise).toMatchObject({
      recentSearch: "Milan result",
      conversation: [
        { role: "user", text: "How did Milan do?" },
        { role: "lookup", query: "Milan result", result: "A public lookup returned evidence." },
        { role: "assistant", text: "Milan won." },
      ],
    });
    expect(reopened.call.session.transcript.at(-1)?.turn).toBeGreaterThan(finalized.at(-1)?.turn ?? 0);
  } finally {
    old.call.stop();
    reopened?.call.stop();
  }
});

// spec: DMN-1641
test("delegates one contextual prompt and binds work to the exact sent text, not the utterance alone", async () => {
  const prior = [{ role: "assistant" as const, turn: 1, text: "Let's use the oak plan.", final: true }];
  const utterance = "Please implement that plan.";
  const run = () =>
    routedCall(
      async function* () {
        yield { type: "delegate" };
      },
      undefined,
      undefined,
      undefined,
      undefined,
      {
        restore: { lines: prior, turns: 1, conversation: [{ role: "assistant", text: prior[0]?.text ?? "" }] },
        remember() {},
      },
    );
  const match = run();
  const unrelated = run();
  try {
    for (const rig of [match, unrelated]) {
      await rig.dictate(utterance);
      await rig.admitted;
      expect(rig.prompts).toHaveLength(1);
      expect(rig.prompts[0]?.startsWith(`${utterance}\n\n`)).toBe(true);
      expect(rig.prompts[0]).toContain("Let's use the oak plan.");
      expect(rig.call.session.voiceAction).toBe(0);
      rig.call.settled(false);
    }
    match.call.threadInput(match.prompts[0]);
    unrelated.call.threadInput(utterance);
    expect(match.opens()).toBe(2);
    expect(unrelated.opens()).toBe(1);
    match.admitReply.resolve({ agentInvoked: true });
    unrelated.admitReply.resolve({ agentInvoked: false });
    await Promise.all([match.admitReply.promise, unrelated.admitReply.promise]);
    expect(match.call.session.voiceAction).toBe(1);
    expect(unrelated.call.session.voiceAction).toBe(0);
  } finally {
    for (const rig of [match, unrelated]) {
      rig.admitReply.resolve({ agentInvoked: false });
      rig.call.stop();
    }
  }
});

// spec: UI-1308
test.each(["resolve", "reject", "timeout", "interrupt", "stop"] as const)(
  "reports an actual voice lookup only until %s",
  async (ending) => {
    const classify = Promise.withResolvers<void>();
    const started = Promise.withResolvers<AbortSignal>();
    const response = Promise.withResolvers<string>();
    const followup = Promise.withResolvers<void>();
    const timeouts: (() => void)[] = [];
    const rig = routedCall(
      async function* (request) {
        if (request.allowSearch) {
          await classify.promise;
          yield { type: "search", query: "oak" };
        } else {
          followup.resolve();
          yield { type: "text", delta: "The lookup is done." };
        }
      },
      undefined,
      (_query, signal) => {
        started.resolve(signal);
        return response.promise;
      },
      undefined,
      undefined,
      undefined,
      (expire) => {
        timeouts.push(expire);
        return () => {};
      },
    );
    try {
      await rig.dictate("Look up oak.");
      expect(rig.call.session.activity).toBeUndefined();
      expect(rig.call.session.voiceAction).toBe(0);
      classify.resolve();
      const signal = await started.promise;
      expect(rig.call.session.activity).toBe("search");
      expect(rig.activities.at(-1)).toBe("search");
      expect(rig.call.session.voiceAction).toBe(1);
      if (ending === "interrupt" || ending === "stop") {
        if (ending === "interrupt") rig.call.interrupt();
        else rig.call.stop();
        expect(signal.aborted).toBe(true);
      } else {
        if (ending === "resolve") response.resolve("Oak evidence");
        if (ending === "reject") response.reject(new Error("Unavailable"));
        if (ending === "timeout") {
          expect(timeouts).toHaveLength(2); // Router deadline, then lookup deadline.
          timeouts[1]?.();
          expect(signal.aborted).toBe(true);
        }
        await followup.promise;
      }
      expect(rig.call.session.activity).toBeUndefined();
      if (ending !== "stop") expect(rig.activities.at(-1)).toBeUndefined();
      expect(rig.call.session.voiceAction).toBe(1);
    } finally {
      response.resolve("");
      rig.call.stop();
    }
  },
);

// spec: UI-1308
test.each(["settled", "early settle", "aborted", "not admitted", "rejected", "unrelated input"] as const)(
  "voice delegation activity is cleared when %s",
  async (ending) => {
    const rig = routedCall(async function* () {
      yield { type: "delegate" };
    });
    try {
      await rig.dictate("Update the notes.");
      await rig.admitted;
      expect(rig.call.session.activity).toBe("delegation");
      expect(rig.activities.at(-1)).toBe("delegation");
      if (ending === "rejected") {
        rig.admitReply.reject(new Error("Cannot prompt"));
        await rig.waitForSpeech("Non sono riuscito a gestire la richiesta.");
      } else if (ending === "not admitted") {
        rig.admitReply.resolve({ agentInvoked: false });
        await rig.admitReply.promise;
      } else {
        rig.call.settled(false);
        rig.call.threadInput(rig.prompts[0]);
        if (ending !== "early settle") {
          rig.admitReply.resolve({ agentInvoked: true });
          await rig.admitReply.promise;
        }
        expect(rig.call.session.activity).toBe("delegation");
        rig.call.interrupt();
        expect(rig.call.session.activity).toBe("delegation");
        if (ending === "unrelated input") rig.call.threadInput("A typed prompt");
        else {
          if (ending === "early settle") {
            rig.call.threadAssistantEnd({
              role: "assistant",
              stopReason: "stop",
              content: [{ type: "text", text: "Done." }],
            });
          }
          rig.call.settled(true, ending === "aborted");
        }
      }
      expect(rig.call.session.activity).toBeUndefined();
      expect(rig.activities.at(-1)).toBeUndefined();
      if (ending === "early settle") {
        rig.admitReply.resolve({ agentInvoked: true });
        await rig.admitReply.promise;
        expect(rig.call.session.activity).toBeUndefined();
      }
      rig.call.settled(false);
      expect(rig.call.session.activity).toBeUndefined();
    } finally {
      rig.admitReply.resolve({ agentInvoked: true });
      rig.call.stop();
    }
  },
);

// spec: DMN-1617
test("delegates the original text once and plays the router's acknowledgement", async () => {
  const utterance = "  Please update the notes.  ";
  const rig = routedCall(async function* () {
    yield { type: "delegate", spoken: "I’ll check the notes." };
  });
  try {
    await rig.dictate(utterance);
    await rig.admitted;
    expect(rig.prompts).toEqual([utterance]);
    rig.call.settled(false);
    rig.call.threadInput(utterance);
    rig.admitReply.resolve({ agentInvoked: true });
    rig.call.settled(true);
    await rig.firstSpeech;
    await rig.poll({ type: "audio", audio: "AQI=" }, { type: "end", audioSentMs: 20 });
    expect(rig.call.playback()).toMatchObject([{ type: "audio" }, { type: "end" }]);
    await rig.call.played();
    expect(rig.spoken()).toEqual(["I’ll check the notes."]);
    expect(rig.prompts).toEqual([utterance]);
  } finally {
    rig.admitReply.resolve({ agentInvoked: true });
    rig.call.stop();
  }
});

// spec: DMN-1637, DMN-1621
test.each([
  "matched",
  "reported failure",
  "settles before admission",
  "unrelated input",
  "aborted",
  "superseded",
  "not admitted",
  "no terminal answer",
])("only carries a bound final answer into the next utterance (%s)", async (kind) => {
  const task = "Invent a word.";
  const followup = "È andato? Quale parola ha scritto?";
  const seen = Promise.withResolvers<Parameters<VoiceRouterDeps["stream"]>[0]>();
  const admissionFinished = Promise.withResolvers<void>();
  const result = kind === "reported failure" ? "Non ha scritto una parola: l'operazione non è riuscita." : "Fiorlume.";
  const rig = routedCall(
    async function* (request) {
      if (request.utterance === task) yield { type: "delegate" };
      else {
        seen.resolve(request);
        const evidence = request.conversation?.find((entry) => entry.role === "work_result");
        const text = evidence?.text.startsWith("Fiorlume.")
          ? "Ha scritto Fiorlume."
          : evidence?.text.startsWith("Non ha scritto")
            ? "Non è riuscito a scriverla."
            : "Non posso verificare l'esito.";
        yield { type: "text", delta: text };
      }
    },
    undefined,
    undefined,
    ({ op }) => {
      if (op === "tts-cancel") admissionFinished.resolve();
      return undefined;
    },
  );
  const finish = (text: string, stopReason: "stop" | "toolUse" = "stop") =>
    rig.call.threadAssistantEnd({ role: "assistant", stopReason, content: [{ type: "text", text }] });
  try {
    await rig.dictate(task);
    await rig.admitted;
    rig.call.settled(false);
    finish("Assistant text before the matching input");
    rig.call.threadInput(task);
    finish("Intermediate narration", "toolUse");
    if (kind === "unrelated input") {
      rig.call.threadInput("Unrelated prompt");
      rig.call.threadInput(task); // Matching text later in the same run must not regain the binding.
    }
    if (kind !== "no terminal answer") {
      rig.call.threadAssistantEnd({
        role: "assistant",
        stopReason: "stop",
        content: [
          { type: "thinking", thinking: "Private thinking" },
          { type: "text", text: `${result} ${"x".repeat(10_000)}` },
        ],
      });
    }
    // The thread RPC is still pending. Cancellation must not retroactively grant ownership of its result.
    if (kind === "superseded") rig.call.interrupt();
    if (kind !== "settles before admission") rig.admitReply.resolve({ agentInvoked: kind !== "not admitted" });
    if (kind === "matched" || kind === "reported failure") await admissionFinished.promise;
    rig.call.settled(true, kind === "aborted");
    rig.admitReply.resolve({ agentInvoked: true });
    // Unrelated input cancels the recording that was open during matched work.
    await (kind === "unrelated input" ? rig.thirdDictation : rig.listeningAgain);
    await rig.dictate(followup);
    const { conversation } = await seen.promise;
    const results = conversation?.filter((entry) => entry.role === "work_result");
    const retained = kind === "matched" || kind === "settles before admission" || kind === "reported failure";
    expect(results).toEqual(
      retained
        ? [
            {
              role: "work_result",
              utterance: task,
              text: `${result} ${"x".repeat(1199 - result.length)}`,
              truncated: true,
            },
          ]
        : [],
    );
    expect(rig.prompts).toEqual([task]);
    const speech = !retained
      ? "Non posso verificare l'esito."
      : kind === "reported failure"
        ? "Non è riuscito a scriverla."
        : "Ha scritto Fiorlume.";
    await rig.waitForSpeech(speech);
    expect(rig.spoken()).toEqual([speech]);
  } finally {
    rig.call.stop();
  }
});

// spec: DMN-1639, DMN-1645
test.each([
  "speak",
  "acknowledging",
  "active dictation",
  "quiet before settlement",
  "noise before settlement",
  "noise after settlement",
  "recognized after noise",
  "ready completion yields to recognition",
  "interrupt after noise",
  "new dictation",
  "interrupt",
  "stop",
  "no report",
  "unrelated",
])("only speaks a fresh completion from matching work without blocking dictation (%s)", async (kind) => {
  const task = "Esegui i test.";
  const report = "All 12 tests passed. Raw output and full details follow.";
  const sentence = "Sono passati tutti e dodici i test.";
  const acknowledgement = "Faccio partire i test.";
  const routed = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<Parameters<NonNullable<VoiceRouterDeps["complete"]>>>();
  const summary = Promise.withResolvers<string>();
  let completions = 0;
  const rig = routedCall(
    async function* () {
      yield kind === "acknowledging" ? { type: "delegate", spoken: acknowledgement } : { type: "delegate" };
    },
    undefined,
    undefined,
    ({ op }) => {
      if (op === "tts-cancel") routed.resolve();
      return undefined;
    },
    (request, signal) => {
      completions++;
      requested.resolve([request, signal]);
      return summary.promise;
    },
  );
  try {
    await rig.dictate(task);
    await rig.admitted;
    rig.call.settled(false);
    rig.call.threadInput(kind === "unrelated" ? "Typed request" : task);
    rig.admitReply.resolve({ agentInvoked: true });
    if (kind === "acknowledging") await rig.firstSpeech;
    else await routed.promise;
    await rig.poll({ type: "open" });
    const sound = Buffer.alloc(16 * 85 * 2, 64).toString("base64");
    const quietFrame = Buffer.alloc(640).toString("base64");
    const quietFrames = async (count: number) => {
      for (let frame = 0; frame < count; frame++) await rig.call.audio(quietFrame);
    };
    if (kind === "active dictation") await rig.poll({ type: "transcript", text: "Sto parlando" });
    if (kind === "quiet before settlement" || kind === "noise before settlement" || kind === "recognized after noise") {
      await rig.call.audio(sound);
      if (kind === "quiet before settlement") {
        await quietFrames(50);
        await rig.poll();
      }
    }
    if (kind !== "no report") {
      rig.call.threadAssistantEnd({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: report }] });
    }
    rig.call.settled(true);
    if (kind === "acknowledging") {
      expect(completions).toBe(0);
      await rig.poll({ type: "audio", audio: "AQI=" }, { type: "end", audioSentMs: 20 });
      rig.call.playback();
      await rig.call.played();
      await rig.poll({ type: "open" });
    }
    const deferred = kind === "noise before settlement" || kind === "recognized after noise";
    const shouldSpeak = [
      "speak",
      "acknowledging",
      "quiet before settlement",
      "noise before settlement",
      "noise after settlement",
    ].includes(kind);
    if (deferred) {
      expect(completions).toBe(0);
      await quietFrames(49);
      await rig.poll();
      expect(completions).toBe(0);
      await quietFrames(1);
      if (kind === "recognized after noise") await rig.poll({ type: "transcript", text: "Sto parlando" });
      else await rig.poll();
    }
    if (["active dictation", "recognized after noise", "no report", "unrelated"].includes(kind)) {
      summary.resolve(sentence);
      await rig.poll();
      expect(completions).toBe(0);
    } else {
      expect(completions).toBe(1);
      const [request, signal] = await requested.promise;
      expect(request).toEqual({ workResult: { role: "work_result", utterance: task, text: report } });
      expect(rig.call.session.dictationReady).toBe(true);
      const readyAtRecognition = kind === "ready completion yields to recognition";
      const becameNoisy = kind === "noise after settlement" || kind === "interrupt after noise" || readyAtRecognition;
      if (becameNoisy) await rig.call.audio(sound);
      if (kind === "interrupt") rig.call.interrupt();
      if (kind === "stop") rig.call.stop();
      if (kind === "new dictation") await rig.poll({ type: "transcript", text: "Sto parlando" });
      summary.resolve(sentence);
      if (becameNoisy) {
        await rig.poll(); // Let the helper finish while the microphone is still noisy.
        expect(rig.spoken()).toEqual([]);
        await quietFrames(49);
        await rig.poll();
        expect(rig.spoken()).toEqual([]);
        if (kind === "interrupt after noise") rig.call.interrupt();
        await quietFrames(1);
        if (readyAtRecognition) {
          // Even another state change after enough quiet must wait for the recovery recognition poll.
          await rig.call.mute(false);
          expect(rig.spoken()).toEqual([]);
          await rig.poll({ type: "transcript", text: "Sto parlando" });
        } else await rig.poll();
        expect(completions).toBe(1);
      }
      if (kind !== "interrupt after noise" && !readyAtRecognition) expect(signal.aborted).toBe(!shouldSpeak);
      if (shouldSpeak) {
        await rig.poll();
        expect(rig.spoken().at(-1)).toBe(sentence);
      } else if (kind !== "stop") await rig.poll();
      if (kind === "new dictation") expect(rig.call.session.dictationReady).toBe(true);
    }
    expect(rig.spoken()).toEqual(
      kind === "acknowledging" ? [acknowledgement, sentence] : shouldSpeak ? [sentence] : [],
    );
    expect(rig.prompts).toEqual([task]);
  } finally {
    rig.call.stop();
  }
});

// spec: DMN-1648
test.each(["invalid", "rejected", "failed", "cancelled"] as const)(
  "completion diagnostics omit private content (%s)",
  async (kind) => {
    const priorDebug = process.env.OMFP_VOICE_ROUTER_DEBUG;
    process.env.OMFP_VOICE_ROUTER_DEBUG = "1";
    const logged = spyOn(console, "info").mockImplementation(() => {});
    const routed = Promise.withResolvers<void>();
    const result = Promise.withResolvers<string>();
    const report = "Private work report.";
    const task = "Run private checks.";
    const rig = routedCall(
      async function* () {
        yield { type: "delegate" };
      },
      undefined,
      undefined,
      ({ op }) => {
        if (op === "tts-cancel") routed.resolve();
        return undefined;
      },
      () => result.promise,
    );
    try {
      await rig.dictate(task);
      await rig.admitted;
      rig.call.settled(false);
      rig.call.threadInput(task);
      rig.admitReply.resolve({ agentInvoked: true });
      await routed.promise;
      await rig.poll({ type: "open" });
      rig.call.threadAssistantEnd({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: report }] });
      rig.call.settled(true);
      const rejected = kind === "invalid" || kind === "rejected";
      if (rejected) await rig.call.audio(Buffer.alloc(640, 64).toString("base64"));
      if (kind === "cancelled") rig.call.interrupt();
      if (kind === "invalid") result.resolve(report);
      else if (kind === "rejected") result.reject(new VoiceCompletionRejected());
      else result.reject(new Error("Private provider failure"));
      await rig.poll();
      expect(rig.spoken()).toEqual([]);
      expect(rig.call.session.dictationReady).toBe(true);
      const completionLogs = logged.mock.calls.filter(
        ([line]) => typeof line === "string" && line.startsWith("[voice-router] completion-summary "),
      );
      expect(completionLogs).toEqual(
        kind === "cancelled"
          ? []
          : [[`[voice-router] completion-summary {"reason":"${rejected ? "invalid" : "failed"}"}`]],
      );
      if (rejected) {
        const quiet = Buffer.alloc(640).toString("base64");
        for (let i = 0; i < 50; i++) await rig.call.audio(quiet);
        await rig.poll();
        await rig.firstSpeech;
        expect(rig.spoken()).toEqual(["La risposta è nel thread."]);
      }
      expect(rig.ended).toEqual([]);
    } finally {
      logged.mockRestore();
      if (priorDebug === undefined) delete process.env.OMFP_VOICE_ROUTER_DEBUG;
      else process.env.OMFP_VOICE_ROUTER_DEBUG = priorDebug;
      rig.call.stop();
    }
  },
);

// spec: DMN-1649
test.each(["unprepared", "prepared"] as const)("expires a %s completion during persistent noise", async (state) => {
  let now = performance.now();
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  const task = "Esegui i test.";
  const report = "The tests ran to completion.";
  const routed = Promise.withResolvers<void>();
  let summaries = 0;
  let memory: VoiceMemory | undefined;
  const rig = routedCall(
    async function* () {
      yield { type: "delegate" };
    },
    undefined,
    undefined,
    ({ op }) => {
      if (op === "tts-cancel") routed.resolve();
      return undefined;
    },
    async () => {
      summaries++;
      return "I test sono terminati.";
    },
    {
      remember: (snapshot) => {
        memory = snapshot;
      },
    },
  );
  try {
    await rig.dictate(task);
    await rig.admitted;
    rig.call.settled(false);
    rig.call.threadInput(task);
    rig.admitReply.resolve({ agentInvoked: true });
    await routed.promise;
    await rig.poll({ type: "open" });
    const sound = Buffer.alloc(640, 64).toString("base64");
    if (state === "unprepared") await rig.call.audio(sound);
    rig.call.threadAssistantEnd({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: report }] });
    rig.call.settled(true);
    // For the prepared case the helper starts synchronously at settlement; noise arrives before it returns.
    for (let i = 0; i < 9; i++) {
      await rig.call.audio(sound);
      now += 5_000;
      await rig.poll();
      expect(rig.spoken()).toEqual([]);
    }
    const quiet = Buffer.alloc(640).toString("base64");
    for (let i = 0; i < 50; i++) await rig.call.audio(quiet);
    await rig.poll();
    expect(rig.spoken()).toEqual([]);
    expect(summaries).toBe(state === "prepared" ? 1 : 0);
    expect(rig.call.session.dictationReady).toBe(true);
    expect(memory?.conversation.at(-1)).toEqual({ role: "work_result", utterance: task, text: report });
  } finally {
    clock.mockRestore();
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
    await rig.poll({ type: "audio", audio: "AQI=" }, { type: "end", audioSentMs: 20 });
    rig.call.playback();
    await rig.call.played();
    expect(rig.spoken().at(-1)).toBe("Non sono riuscito a gestire la richiesta.");
    expect(rig.prompts).toEqual([]);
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
      yield request.working
        ? { type: "revise", spoken: "I’m checking the other file." }
        : { type: "delegate", spoken: "I’ll check the file." };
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
    await rig.waitForSpeech("I’m checking the other file.");
    expect(rig.prompts).toEqual([task]);
    expect(rig.spoken()).toEqual(["I’ll check the file.", "I’m checking the other file."]);
  } finally {
    rig.admitReply.resolve({ agentInvoked: true });
    rig.call.stop();
  }
});

// spec: DMN-1620
test("status answers from a matching pending delegation without prompting the thread again", async () => {
  const task = "Please update the notes.";
  const pending = "I’m still working on it.";
  const rig = routedCall(async function* (request) {
    yield request.working ? { type: "status", spoken: pending } : { type: "delegate", spoken: "I’ll check." };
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
    await rig.waitForSpeech(pending);
    expect(rig.spoken()).toEqual(["I’ll check.", pending]);
    expect(rig.prompts).toEqual([task]);
  } finally {
    rig.admitReply.resolve({ agentInvoked: true });
    rig.call.stop();
  }
});

// spec: DMN-1647
test.each([
  "settled",
  "no report",
  "unrelated input after settlement",
  "aborted",
  "newer dictation",
  "interrupt",
] as const)("a delayed status uses only the same delegation's settlement (%s)", async (ending) => {
  const task = "Please update the notes.";
  const started = Promise.withResolvers<void>();
  const decide = Promise.withResolvers<void>();
  const statusClosed = Promise.withResolvers<void>();
  let statusStream: string | undefined;
  let summaries = 0;
  const rig = routedCall(
    async function* (request) {
      if (!request.working) yield { type: "delegate" };
      else {
        started.resolve();
        await decide.promise;
        yield { type: "status", spoken: "I’m still working on it." };
      }
    },
    undefined,
    undefined,
    (request) => {
      if (request.op === "tts-cancel" && request.id === statusStream) statusClosed.resolve();
      return undefined;
    },
    async () => {
      summaries++;
      return "Ho aggiornato le note.";
    },
  );
  try {
    await rig.dictate(task);
    await rig.admitted;
    rig.call.settled(false);
    rig.call.threadInput(task);
    rig.admitReply.resolve({ agentInvoked: true });
    await rig.listeningAgain;
    await rig.dictate("How’s it going?");
    await started.promise;
    statusStream = rig.requests.findLast(({ op }) => op === "tts-open")?.id;
    if (ending !== "no report") {
      rig.call.threadAssistantEnd({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "The notes have been updated." }],
      });
    }
    rig.call.settled(true, ending === "aborted");
    if (ending === "unrelated input after settlement") {
      rig.call.threadInput("An independent request");
      rig.call.settled(false);
    }
    const silent = ending === "newer dictation" || ending === "interrupt";
    if (ending === "newer dictation") {
      await rig.thirdDictation;
      await rig.poll({ type: "open" }, { type: "transcript", text: "One more thing" });
    }
    if (ending === "interrupt") rig.call.interrupt();
    decide.resolve();
    if (silent) {
      await statusClosed.promise;
      await rig.poll();
      expect(rig.spoken()).toEqual([]);
    } else {
      await rig.firstSpeech;
      await rig.poll({ type: "audio", audio: "AQI=" }, { type: "end", audioSentMs: 20 });
      rig.call.playback();
      await rig.call.played();
      expect(rig.spoken()).toEqual([
        ending === "settled"
          ? "La risposta è nel thread."
          : ending === "no report"
            ? "Il lavoro non è più in corso."
            : "Non sono riuscito a gestire la richiesta.",
      ]);
    }
    if (ending === "newer dictation") {
      expect(rig.call.session.transcript.at(-1)).toMatchObject({ text: "One more thing", final: false });
      expect(rig.call.session.dictationReady).toBe(true);
    }
    expect(summaries).toBe(0);
    expect(rig.prompts).toEqual([task]);
  } finally {
    decide.resolve();
    rig.admitReply.resolve({ agentInvoked: true });
    rig.call.stop();
  }
});

// spec: DMN-1620
test("canceling partial Dictate during a routed acknowledgement keeps the assistant transcript finalizable", async () => {
  const task = "Please update the notes.";
  const acknowledgement = "I’ll check the notes.";
  const rig = routedCall(async function* () {
    yield { type: "delegate", spoken: acknowledgement };
  });
  try {
    await rig.dictate(task);
    await rig.admitted;
    await rig.firstSpeech;
    rig.call.settled(false);
    rig.call.threadInput(task);
    rig.admitReply.resolve({ agentInvoked: true });
    await rig.listeningAgain;
    await rig.poll({ type: "open" }, { type: "transcript", text: "A partial follow-up" });
    await rig.call.mute(true);
    await rig.poll({ type: "audio", audio: "AQI=" }, { type: "end", audioSentMs: 20 });
    expect(rig.call.session.transcript.map(({ text, final }) => ({ text, final }))).toEqual([
      { text: task, final: true },
      { text: acknowledgement, final: true },
    ]);
  } finally {
    rig.admitReply.resolve({ agentInvoked: true });
    rig.call.stop();
  }
});

// spec: DMN-1620
test.each(["status", "revise"] as const)("refuses %s after the work stops matching", async (type) => {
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
        yield { type, spoken: "The original task is still running." };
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
    await rig.dictate(type === "status" ? "How’s it going?" : "Check the other file instead.");
    await started.promise;
    rig.call.threadInput("An independent message");
    decide.resolve();
    await rig.waitForSpeech("Non sono riuscito a gestire la richiesta.");
    expect(revisions).toEqual([]);
    expect(rig.spoken()).not.toContain("The original task is still running.");
    expect(rig.prompts).toEqual([task]);
    expect(rig.call.session.dictationReady).toBe(false);
  } finally {
    decide.resolve();
    rig.admitReply.resolve({ agentInvoked: true });
    rig.call.stop();
  }
});

// spec: DMN-1621, UI-1312
test("interrupting a routed reply keeps the visible row but cancels its synthesis and discards buffered audio", async () => {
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
    const turn = rig.call.session.transcript.at(-1)?.turn;
    expect(rig.call.playback()).toMatchObject([{ type: "audio", turn }]);
    await rig.poll({ type: "audio", audio: "AwQ=" });
    rig.call.interrupt();
    expect(signal.aborted).toBe(true);
    expect(rig.call.playback()).toEqual([]);
    expect(rig.call.session.transcript.at(-1)).toMatchObject({ turn, text: "Here’s a quick answer.", final: false });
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

// spec: DMN-1646, DMN-1648
test("an end-only synthesis leaves no assistant reply or playback wait and accepts the next utterance", async () => {
  const priorDebug = process.env.OMFP_VOICE_ROUTER_DEBUG;
  process.env.OMFP_VOICE_ROUTER_DEBUG = "1";
  const logged = spyOn(console, "info").mockImplementation(() => {});
  const snapshots: VoiceMemory[] = [];
  const rig = routedCall(
    async function* () {
      yield { type: "text", delta: "Here’s a quick answer." };
    },
    undefined,
    undefined,
    undefined,
    undefined,
    { remember: (snapshot) => snapshots.push(snapshot) },
  );
  try {
    await rig.dictate("First question?");
    await rig.firstSpeech;
    await rig.poll({ type: "end", audioSentMs: 0 });
    expect(rig.call.playback()).toEqual([]);
    expect(rig.call.session.transcript).toMatchObject([{ role: "user", text: "First question?", final: true }]);
    expect(snapshots.at(-1)?.conversation).toEqual([{ role: "user", text: "First question?" }]);
    expect(rig.spoken()).toEqual(["Here’s a quick answer."]); // No retry.
    expect(
      logged.mock.calls.filter(
        ([line]) => typeof line === "string" && line.startsWith("[voice-router] synthesis-skipped "),
      ),
    ).toEqual([['[voice-router] synthesis-skipped {"reason":"no-audio"}']]);
    await rig.poll({ type: "open" });
    expect(rig.call.session.phase).toBe("listening"); // No stale playback acknowledgement was needed.
    await rig.dictate("Second question?");
    await rig.secondSpeech;
    await rig.poll({ type: "audio", audio: "AQI=" }, { type: "end", audioSentMs: 20 });
    expect(rig.call.playback()).toMatchObject([{ type: "audio" }, { type: "end" }]);
    expect(rig.call.session.transcript.at(-1)).toMatchObject({ role: "assistant", final: true });
    expect(rig.call.session.phase).toBe("speaking");
    await rig.call.played();
    await rig.poll({ type: "open" });
    expect(rig.call.session.phase).toBe("listening");
    expect(rig.ended).toEqual([]);
  } finally {
    logged.mockRestore();
    if (priorDebug === undefined) delete process.env.OMFP_VOICE_ROUTER_DEBUG;
    else process.env.OMFP_VOICE_ROUTER_DEBUG = priorDebug;
    rig.call.stop();
  }
});

// spec: DMN-1627, UI-1312
test.each([
  { audioSentMs: 200, waitMs: 10_200 },
  { audioSentMs: 60_000, waitMs: 70_000 },
  { audioSentMs: 600_000, waitMs: 100_000 },
])(
  "allows $waitMs for browser drain after delivering the end ($audioSentMs ms of audio)",
  async ({ audioSentMs, waitMs }) => {
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const rig = routedCall(async function* () {
      yield { type: "text", delta: "Here’s a quick answer." };
    });
    try {
      await rig.dictate("A quick question?");
      await rig.firstSpeech;
      await rig.poll({ type: "audio", audio: "AQI=" }, { type: "end", audioSentMs });
      now += 5_000;
      await rig.poll();
      expect(rig.call.playback()).toMatchObject([{ type: "audio" }, { type: "end", audioSentMs }]);
      now += waitMs;
      await rig.poll();
      expect(rig.ended).toEqual([]);
      expect(rig.call.session.phase).toBe("speaking");
      now++;
      await rig.poll();
      expect(rig.ended).toEqual(["Claude audio playback did not finish."]);
    } finally {
      clock.mockRestore();
      rig.call.stop();
    }
  },
);

// spec: DMN-1640, UI-1312
test("interrupted transcript rows age out without removing the current synthesis row", async () => {
  let finished = Promise.withResolvers<void>();
  const rig = routedCall(
    async function* () {
      yield { type: "text", delta: "Here’s a quick answer." };
    },
    undefined,
    undefined,
    ({ op }) => {
      if (op === "tts-finish") finished.resolve();
      return undefined;
    },
  );
  try {
    await rig.dictate("First question?");
    await rig.firstSpeech;
    await rig.poll({ type: "audio", audio: "AQI=" });
    rig.call.playback();
    rig.call.interrupt();
    expect(rig.call.session.transcript[1]).toMatchObject({ final: false });

    for (let i = 1; i <= MAX_VOICE_LINES / 2; i++) {
      finished = Promise.withResolvers<void>();
      await rig.dictate(`Question ${i}?`);
      await finished.promise;
      expect(rig.call.session.transcript.length).toBeLessThanOrEqual(MAX_VOICE_LINES);
      const row = rig.call.session.transcript.at(-1);
      expect(row).toMatchObject({ text: "Here’s a quick answer.", final: false });
      await rig.poll({ type: "audio", audio: "AQI=" }, { type: "end", audioSentMs: 20 });
      expect(rig.call.session.transcript.at(-1)).toMatchObject({ turn: row?.turn, final: true });
      rig.call.playback();
      await rig.call.played();
    }
    expect(rig.call.session.transcript[0]).toMatchObject({ text: "Question 1?", final: true });
  } finally {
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
    await rig.poll({ type: "audio", audio: "AQI=" }, { type: "end", audioSentMs: 20 });
    rig.call.playback();
    await rig.call.played();
    expect(rig.spoken()).toEqual(["Here’s the first sentence.", "Non sono riuscito a gestire la richiesta."]);
    const writes = rig.requests.filter((request) => request.op === "tts-text");
    expect(new Set(writes.map(({ id }) => id)).size).toBe(2);
    expect(rig.ended).toEqual([]);
  } finally {
    rig.call.stop();
  }
});
