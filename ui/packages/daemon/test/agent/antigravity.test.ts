// DMN-1795, DMN-1796, DMN-1797. One actual JSON-RPC subprocess per prompt. The installed CLI test uses a new, unsigned-in home.
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { activity, type ThreadEvent } from "@omfp/core";
import { profileEnvironment } from "../../src/native/account.ts";
import { openAntigravity } from "../../src/native/antigravity.ts";
import { NativeConversation } from "../../src/native/conversation.ts";
import { RpcFailure } from "../../src/rpc.ts";
import { Signals } from "../workspace/harness.ts";

async function open(
  variant = "normal",
  access: "supervised" | "full" = "supervised",
  resume?: string,
  installed?: string,
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "omfp-agy-")));
  const events: ThreadEvent[] = [];
  const settled = new Signals<boolean>();
  const questions = new Signals<string>();
  const publish = (e: ThreadEvent) => {
    events.push(e);
    const step = activity(e);
    if (step?.type === "agent_settled") settled.push(step.aborted);
    if (e.kind === "interaction") questions.push(e.request.id);
  };
  let granted = true;
  const remove = () => rmSync(home, { recursive: true, force: true });
  try {
    const session = await openAntigravity(
      {
        command: installed
          ? [installed]
          : [process.execPath, fileURLToPath(new URL("../fixtures/antigravity-peer.ts", import.meta.url)), variant],
        env: profileEnvironment("antigravity", { home }),
        cwd: home,
        access,
        authorize() {
          if (!granted)
            throw new RpcFailure("conflict", "The test grant was withdrawn. Restore it before asking again.");
        },
      },
      resume,
      publish,
    );
    const agent = new NativeConversation(session, publish);
    return {
      agent,
      events,
      settled,
      questions,
      id: session.id,
      say: (text: string) => agent.say({ text, when: "alone" }),
      answer: (interactionId: string, confirmed: boolean) =>
        agent.answer({ interactionId, response: { confirmed }, resolution: { client: "window", by: "client" } }),
      revoke: () => {
        granted = false;
      },
      async [Symbol.asyncDispose]() {
        try {
          await session.close();
        } finally {
          remove();
        }
      },
    };
  } catch (error) {
    remove();
    throw error;
  }
}

// spec: DMN-1811
test("a tool failure with no later answer explains the incomplete turn once, even after a successful tool", async () => {
  await using f = await open();
  for (const kind of ["quiet", "blank", "recovered"]) {
    const at = f.events.length;
    await f.say(`failed-tool-${kind}`);
    expect(await f.settled.next()).toBe(false);
    const steps = f.events.slice(at).map(activity);
    expect(steps.filter((s) => s?.type === "agent_start")).toHaveLength(1);
    expect(steps.filter((s) => s?.type === "tool_execution_end")).toHaveLength(2);
    const messages = steps.flatMap((s) =>
      s?.type === "message_end" && s.message.role === "assistant" ? [s.message] : [],
    );
    const errors = messages.filter((m) => m.stopReason === "error");
    if (kind === "recovered") {
      expect(errors).toHaveLength(0);
      expect(JSON.stringify(messages)).toContain("supplied text");
    } else {
      expect(errors).toHaveLength(1);
      expect(messages.at(-1)?.errorMessage).toMatch(/Antigravity.*tool failed.*already.*Check/);
    }
    expect(JSON.stringify(steps)).not.toMatch(/private-/);
  }
});

// spec: DMN-1795
test("Antigravity refuses mismatched capabilities, wire, access, identity, login and stale sessions before any prompt", async () => {
  for (const variant of ["version", "mode", "mode-absent", "old", "text-only"])
    await expect(open(variant)).rejects.toMatchObject({ code: "unsupported" });
  await expect(open("wire")).rejects.toMatchObject({ code: "thread_failed" });
  await expect(open("login")).rejects.toMatchObject({ code: "unauthorized" });
  await expect(open("other", "supervised", "ag-native")).rejects.toMatchObject({ code: "conflict" });
  await expect(open("normal", "supervised", "gone")).rejects.toMatchObject({ code: "conflict" });
});

// spec: DMN-1796
test("Antigravity resumes its own session on a fresh connection, streams the reply, and keeps only the public tool status", async () => {
  await using f = await open();
  expect(f.id).toBe("ag-native");
  await f.say("report");
  expect(await f.settled.next()).toBe(false);
  await f.agent.say({ text: "image", images: [{ type: "image", mimeType: "image/png", data: "YWJj" }], when: "alone" });
  expect(await f.settled.next()).toBe(false);
  await f.say("empty");
  expect(await f.settled.next()).toBe(false);
  const output = JSON.stringify(f.events);
  expect(output).toContain("new reply");
  expect(output).toContain("resume reply");
  expect(output).not.toMatch(/wrong-session|late reply|private-/);
  const steps = f.events.map(activity);
  expect(steps.filter((s) => s?.type === "tool_execution_end")).toHaveLength(2);
  expect(steps.filter((s) => s?.type === "message_update")).toHaveLength(4);
  expect(steps.filter((s) => s?.type === "agent_start")).toHaveLength(3);
  await using cold = await open("normal", "supervised", f.id);
  await cold.say("report");
  await cold.settled.next();
  expect(JSON.stringify(cold.events)).toContain("resume reply");
});

// spec: DMN-1796
test("rejection hides the prompt, an unacknowledged turn blocks replay, and a mode switch interrupts the connection", async () => {
  await using f = await open();
  await expect(f.say("refuse")).rejects.toMatchObject({ code: "omp_error" });
  expect(f.events).toHaveLength(0);
  await f.say("report");
  await f.settled.next();
  f.revoke();
  await expect(f.say("report")).rejects.toMatchObject({ code: "conflict" });
  for (const text of ["die", "bad", "moved"]) {
    await using doomed = await open();
    await expect(doomed.say(text)).rejects.toMatchObject({ details: { effect: "unknown" } });
    await expect(doomed.say("report")).rejects.toMatchObject({ details: { effect: "unknown" } });
    expect(doomed.events).toHaveLength(0);
  }
});

// spec: DMN-1796, DMN-1797
test("Antigravity Stop cancels a live approval first, withdraws a draft and resumes without replay", async () => {
  await using f = await open();
  await f.say("stop");
  const pending = await f.questions.next();
  await f.agent.say({ text: "keep this", when: "soon" });
  await expect(f.agent.say({ text: "steer", when: "into-turn" })).rejects.toMatchObject({ code: "unsupported" });
  expect(await f.agent.stop(null)).toEqual({ soon: [{ text: "keep this" }], after: [] });
  expect(await f.settled.next()).toBe(true);
  await expect(f.answer(pending, true)).rejects.toMatchObject({ code: "already_resolved" });
  await f.say("report");
  expect(await f.settled.next()).toBe(false);
  expect(JSON.stringify(f.events)).toContain("resume reply");
  expect(f.settled.pending).toBe(0);
});

// spec: DMN-1797
test("a supervised ACP choice shows the command, spends one reply, and rechecks the grant", async () => {
  for (const choice of ["approve", "reject", "revoke"]) {
    await using f = await open();
    await f.say("question");
    const id = await f.questions.next();
    expect(JSON.stringify(f.events)).toContain("echo reviewed");
    if (choice === "revoke") {
      f.revoke();
      await expect(f.answer(id, true)).rejects.toMatchObject({ code: "conflict" });
    } else await f.answer(id, choice === "approve");
    await expect(f.answer(id, true)).rejects.toMatchObject({ code: "already_resolved" });
    await f.settled.next();
    const output = JSON.stringify(f.events);
    expect(output).toContain(choice === "approve" ? '"one"' : '"no"');
    expect(output).not.toMatch(/private-|forever/);
  }
});

// spec: DMN-1797
test("Full access selects just allow_once. Ambiguous choices, forms, foreign sessions and permanent grants get no permission", async () => {
  await using f = await open("normal", "full");
  for (const text of ["question", "foreign", "only-always", "ambiguous", "collision", "form"]) {
    f.events.length = 0;
    await f.say(text);
    expect(await f.settled.next()).toBe(false);
    expect(f.questions.pending).toBe(0);
    const output = JSON.stringify(f.events);
    expect(output).toContain(text === "question" ? '"one"' : '"cancelled"');
    expect(output).not.toContain("forever");
  }
  await using quiet = await open();
  await quiet.say("obscure");
  await quiet.settled.next();
  expect(quiet.questions.pending).toBe(0);
  expect(JSON.stringify(quiet.events)).toContain('"no"');
});

const cli = process.env.OMFP_TEST_AGY;
test.skipIf(!cli)(
  "installed agy speaks ACP and reports that the isolated profile needs sign-in",
  async () => {
    await expect(open("normal", "supervised", undefined, cli)).rejects.toMatchObject({
      code: "unauthorized",
      message: expect.stringMatching(/sign in/i),
    });
  },
  20000,
);
