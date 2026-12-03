// The flavor's word completion (`predict.ts`): the workspace methods `prompts.predict_word` and
// `prompts.predict_word_feedback`, learned from the user's messages to the fake thread host, no model call.

import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ServerFrame } from "@omfp/protocol";
import { resultOf } from "../../../daemon/test/kernel/support.ts";
import { MAX_FOLLOWERS, MAX_LEARNED_CHARS, MAX_WORDS, WordModel, wordQueryAt } from "../../src/predict/ngram.ts";
import { FlavorDaemon } from "./daemon.ts";

const INIT = `import { predictPlugin } from "@omfp/flavor";
export default (ctx) => { ctx.plugin(predictPlugin); };`;

let daemon: FlavorDaemon;
let threadId: string;

async function followThread(): Promise<void> {
  const index = resultOf(await daemon.socket.request("subscribe", { topic: "index" })) as {
    state: { threads: { id: string }[] };
  };
  const existing = index.state.threads[0]?.id;
  threadId =
    existing ??
    (
      resultOf(await daemon.socket.request("threads.create", { workspace: { id: daemon.workspaceId } })) as {
        id: string;
      }
    ).id;
  resultOf(await daemon.socket.request("subscribe", { topic: `thread/${threadId}` }));
}

beforeEach(async () => {
  daemon = await FlavorDaemon.start(INIT);
  await followThread();
});

afterEach(async () => {
  await daemon.stop();
});

async function restart(): Promise<void> {
  await daemon.restart();
  await followThread();
}

/** Sends `text` and waits until the fake agent answered it. */
async function say(text: string): Promise<void> {
  const { socket } = daemon;
  const settled = socket.frames.length;
  resultOf(await socket.request("thread.prompt", { threadId, text }));
  await socket.next(`the answer to ${text}`, (frame: ServerFrame) => {
    if (frame.type !== "event" || socket.frames.indexOf(frame) < settled) return false;
    const event = frame.event as { kind: string; event?: { type: string } };
    return event.kind === "pi" && event.event?.type === "agent_settled";
  });
}

const predict = async (text: string, cursor = text.length) =>
  (await daemon.call("prompts.predict_word", { text, cursor })) as { suffix: string | null };

const feedback = (text: string, cursor: number, suggestion: string, accepted: boolean) =>
  daemon.request("prompts.predict_word_feedback", { text, cursor, suggestion, accepted });

// spec: DMN-949, PRT-226
test("a word the user wrote completes, preferring the word that followed the previous one", async () => {
  expect(await predict("please refa")).toEqual({ suffix: null });
  await say("please refactor the parser module");
  await say("refactor the parser again, then refresh the docs");
  expect(await predict("please refa")).toEqual({ suffix: "ctor" });
  expect(await predict("the pa")).toEqual({ suffix: "rser" });
  // "refactor" is the more frequent, but "refresh" followed "then".
  expect(await predict("then ref")).toEqual({ suffix: "resh" });
  expect(await predict("please REF")).toEqual({ suffix: "ACTOR" });
  expect(await predict("unknownwor")).toEqual({ suffix: null });
  expect(await predict("please refa", 3)).toEqual({ suffix: null });
  expect(await daemon.request("prompts.predict_word", { text: "re", cursor: 9 })).toMatchObject({
    ok: false,
    error: { code: "bad_request" },
  });
});

// spec: DMN-949
test("only the user's sent prompts teach it, from the prompt history, also after a restart", async () => {
  await say("please refactor the parser");
  await say("refactor it");
  // An agent's message to the thread is not the user typing.
  // The user's own text spells it with JSON escapes, so only the agent's message has the word.
  const spelled = String.raw`\u0078ylophone \u0078ylophone \u0078ylophone`;
  await say(`call thread.prompt {"threadId":"${threadId}","text":"${spelled}"}`);
  await daemon.socket.next("the agent's message", (frame: ServerFrame) => {
    if (frame.type !== "event") return false;
    const event = frame.event as {
      kind: string;
      event?: { type: string; message?: { role: string; content: unknown } };
    };
    return (
      event.kind === "pi" &&
      event.event?.type === "message_end" &&
      JSON.stringify(event.event.message?.content).includes('"xylophone xylophone xylophone"')
    );
  });
  expect(await predict("xylo")).toEqual({ suffix: null });
  expect(await predict("please refa")).toEqual({ suffix: "ctor" });

  await restart();
  // The model lives in the workspace host: what it knows again comes from the daemon's prompt history.
  expect(await predict("please refa")).toEqual({ suffix: "ctor" });
});

// spec: DMN-949
test("a prompt sent after a request is learned by the next one", async () => {
  await say("first we deploy");
  expect(await predict("we depl")).toEqual({ suffix: "oy" });
  expect(await predict("then refa")).toEqual({ suffix: null });
  await say("then refactor");
  await say("then refactor");
  expect(await predict("then refa")).toEqual({ suffix: "ctor" });
});

// spec: DMN-950
test("no completion in code, commands, paths or mid-word", () => {
  expect(wordQueryAt("please refa", 11)).toEqual({ prefix: "refa", previous: "please" });
  expect(wordQueryAt("Done. refa", 10)).toEqual({ prefix: "refa", previous: undefined });
  expect(wordQueryAt("look at `refa", 13)).toBeUndefined();
  expect(wordQueryAt("```\nrefa", 8)).toBeUndefined();
  expect(wordQueryAt("/refa", 5)).toBeUndefined();
  expect(wordQueryAt("open src/refa", 13)).toBeUndefined();
  expect(wordQueryAt("refactor", 3)).toBeUndefined();
  expect(wordQueryAt("r", 1)).toBeUndefined();
  expect(wordQueryAt("refa\nmore", 4)).toEqual({ prefix: "refa", previous: undefined });
});

// spec: DMN-951, PRT-227
test("feedback weighs later answers and is kept in the plugin's data folder across restarts", async () => {
  await say("deploy the service, then check the deployment logs");
  await say("deploy it again and watch the deployment");
  expect(await predict("we dep")).toEqual({ suffix: "loy" });
  for (let i = 0; i < 3; i += 1) {
    resultOf(await feedback("we dep", 6, "loy", false));
    resultOf(await feedback("we dep", 6, "loyment", true));
  }
  expect(await predict("we dep")).toEqual({ suffix: "loyment" });
  expect(await feedback("x", 1, "", true)).toMatchObject({ ok: false, error: { code: "bad_request" } });

  await restart();
  expect(await predict("we dep")).toEqual({ suffix: "loyment" });
});

// spec: DMN-957
test("the word model stays bounded: rare words and rare pairs go, frequent ones stay", () => {
  const model = new WordModel();
  model.learn("deployment deployment deployment");
  model.learn("then refactor then refactor then refactor");
  // Distinct words the user never repeats (identifiers, pasted output), and many words after "then".
  for (let i = 0; i < MAX_WORDS * 2; i += 1) model.learn(`zq${i.toString(36)}x then w${i.toString(36)}y`);
  const { words, pairs } = model.size;
  expect(words).toBeLessThanOrEqual(MAX_WORDS);
  expect(pairs).toBeLessThanOrEqual(words * MAX_FOLLOWERS);
  expect(model.complete({ prefix: "depl", previous: undefined })).toBe("oyment");
  expect(model.complete({ prefix: "ref", previous: "then" })).toBe("actor");
});

// spec: DMN-957
test("a huge text is learned only up to its first characters, and stays within the vocabulary bound", () => {
  const model = new WordModel();
  // Far more distinct words than the bound, and a word that appears only past the learned start.
  const words = Array.from(
    { length: 200_000 },
    (_, i) => `w${i.toString(26).replace(/\d/g, (d) => "abcdefghij"[Number(d)] ?? "")}`,
  );
  const huge = `${words.join(" ")} latecomer latecomer`;
  expect(huge.length).toBeGreaterThan(MAX_LEARNED_CHARS * 10);
  model.learn(huge);
  expect(model.size.words).toBeLessThanOrEqual(MAX_WORDS);
  expect(model.complete({ prefix: "lateco", previous: undefined })).toBeNull();
});

// spec: DMN-949
test("one request learns a bounded part of the history; later requests learn the rest", async () => {
  const names = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
  for (const name of names)
    await say(`${name}marker ${name}marker ${"filler ".repeat(Math.ceil(MAX_LEARNED_CHARS / 7))}`);
  expect(await predict("foxtrotmar")).toEqual({ suffix: null });
  expect(await predict("alphamar")).toEqual({ suffix: "ker" });
  expect(await predict("foxtrotmar")).toEqual({ suffix: "ker" });
});
