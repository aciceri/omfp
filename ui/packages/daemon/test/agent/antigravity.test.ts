// DMN-1813, DMN-1796, DMN-1797. One actual JSON-RPC subprocess per prompt. The installed CLI test uses a new, unsigned-in home.
import { expect, jest, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { activity, type ThreadEvent } from "@omfp/core";
import { profileEnvironment } from "../../src/native/account.ts";
import { openAntigravity } from "../../src/native/antigravity.ts";
import { type Bridge, openBridge } from "../../src/native/bridge.ts";
import { NativeConversation } from "../../src/native/conversation.ts";
import { RpcFailure } from "../../src/rpc.ts";
import { Signals } from "../workspace/harness.ts";

async function open(
  variant = "normal",
  access: "supervised" | "full" = "supervised",
  resume?: string,
  installed?: string,
  openTools?: () => Bridge,
  thinkingLevel?: string,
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
        ...(openTools && { openTools }),
        ...(thinkingLevel && { thinkingLevel }),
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
      session,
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

// spec: DMN-2115, DMN-1796, DMN-1797
test("ACP keeps answering distinct requests and rejects a late duplicate on that connection", async () => {
  await using f = await open("normal", "full");
  await f.say("many questions");
  await f.settled.next();
  expect(JSON.stringify(f.events.at(-2))).toContain("answered 4200");
  await f.say("many questions duplicate");
  await f.settled.next();
  expect(JSON.stringify(f.events.at(-2))).toContain("may have run");
  await expect(f.say("must not run")).rejects.toMatchObject({ details: { previousEffect: "unknown" } });
}, 15_000);

// spec: DMN-2115, DMN-1796
test("ACP streams replies larger than its assembly buffer without losing text or the session", async () => {
  await using f = await open();
  await f.say("long output");
  await f.settled.next();
  const text = f.events.flatMap((event) => {
    const step = activity(event);
    if (step?.type !== "message_end" || step.message.role !== "assistant" || !Array.isArray(step.message.content))
      return [];
    return step.message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  });
  const expected = Array.from({ length: 5 }, (_, i) => String(i).repeat(600_000)).join("");
  expect(text.length).toBeGreaterThan(1);
  expect(text.join("") === expected).toBe(true);
  await f.say("follow");
  await f.settled.next();
  expect(JSON.stringify(f.events.at(-2))).toContain("reply");
});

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

// spec: DMN-1813
test("Antigravity refuses mismatched capabilities, wire, access, identity, login and stale sessions before any prompt", async () => {
  for (const variant of ["version", "mode", "mode-absent", "old", "text-only"])
    await expect(open(variant)).rejects.toMatchObject({ code: "unsupported" });
  await expect(open("wire")).rejects.toMatchObject({ code: "thread_failed" });
  await expect(open("login")).rejects.toMatchObject({ code: "unauthorized" });
  await expect(open("other", "supervised", "ag-native")).rejects.toMatchObject({ code: "conflict" });
  await expect(open("normal", "supervised", "gone")).rejects.toMatchObject({ code: "conflict" });
});

// spec: DMN-1814, DMN-1797
test("ACP names only this connection's OMFP requests and keeps raw arguments out of its history", async () => {
  const sockets: string[] = [];
  const provision = () => {
    const bridge = openBridge(async () => "unused");
    sockets.push(bridge.config.env.OMFP_TOOL_SOCKET);
    return bridge;
  };
  await using f = await open("normal", "supervised", undefined, undefined, provision);
  await f.say("inspect-mcp");
  await f.answer(await f.questions.next(), true);
  await f.settled.next();
  expect(sockets).toHaveLength(1);
  expect(sockets.some((path) => existsSync(path))).toBe(false);
  const record = JSON.stringify(f.events);
  expect(record).toContain("antigravity.omfp_catalog");
  expect(record).toContain("Call omfp_catalog");
  expect(record).toContain('"one"');
  expect(record).not.toMatch(/private-|OMFP_TOOL|omfp-tools-/);
  f.events.length = 0;
  await f.say("another-mcp");
  await f.settled.next();
  expect(new Set(sockets).size).toBe(2);
  expect(sockets.some((path) => existsSync(path))).toBe(false);
  expect(f.questions.pending).toBe(0);
  expect(JSON.stringify(f.events)).not.toContain("omfp_catalog");
});

// spec: DMN-1814
test("ACP will not send a follow-up when only the first pipe loaded the tools", async () => {
  const sockets: string[] = [];
  await using f = await open("missing", "full", undefined, undefined, () => {
    const bridge = openBridge(async () => "unused");
    sockets.push(bridge.config.env.OMFP_TOOL_SOCKET);
    return { ...bridge, ready: () => bridge.ready(200) };
  });
  await f.say("follow");
  await f.settled.next();
  await expect(f.say("follow")).rejects.toMatchObject({
    code: "unsupported",
    message: expect.stringMatching(/OMFP tools.*No prompt/),
  });
  expect(JSON.stringify(f.events)).not.toContain("resume reply");
  expect(sockets).toHaveLength(2);
  expect(sockets.some((path) => existsSync(path))).toBe(false);
});

// spec: DMN-1781, DMN-1814
test("a refused prompt retains its refusal even when releasing the ACP bridge fails", async () => {
  let releases = 0;
  await using f = await open("normal", "full", undefined, undefined, () => {
    const bridge = openBridge(async () => "unused");
    return {
      ...bridge,
      async close() {
        releases++;
        await bridge.close();
        throw Object.assign(new Error("private-path"), { code: "EIO" });
      },
    };
  });
  await expect(f.say("refuse")).rejects.toMatchObject({
    code: "omp_error",
    message: expect.stringMatching(/refused.*closing bridge/),
    details: { cleanup: [{ resource: "bridge", code: "EIO" }] },
  });
  expect(releases).toBe(1);
  expect(f.events).toHaveLength(0);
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

// spec: DMN-1796, DMN-1824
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
    await expect(doomed.say("report")).rejects.toMatchObject({ details: { previousEffect: "unknown" } });
    expect(doomed.events).toHaveLength(0);
  }
});

// spec: DMN-1823, DMN-1796, DMN-1824
test("a silent ACP peer still times out before acceptance and the prompt is never replayed", async () => {
  await using f = await open();
  jest.useFakeTimers();
  const pending = f.say("no-receipt");
  try {
    // Let the peer's first retirement tick elapse before returning to the real clock.
    jest.advanceTimersByTime(601_000);
  } finally {
    jest.useRealTimers();
  }
  await expect(pending).rejects.toMatchObject({ details: { effect: "unknown" } });
  await expect(f.say("follow")).rejects.toMatchObject({ details: { previousEffect: "unknown" } });
  expect(f.events).toHaveLength(0);
});

// spec: DMN-1823, DMN-1796, DMN-1797
test("accepted Antigravity work survives hours under the clock and still finishes once", async () => {
  await using f = await open();
  jest.useFakeTimers();
  let question: string;
  try {
    await f.say("approve");
    question = await f.questions.next();
    jest.advanceTimersByTime(3 * 60 * 60_000);
  } finally {
    jest.useRealTimers();
  }
  await f.answer(question, true);
  expect(await f.settled.next()).toBe(false);
  expect(JSON.stringify(f.events)).toContain('"one"');
  expect(JSON.stringify(f.events)).not.toContain("lost contact");
  await f.say("follow");
  await f.settled.next();
  expect(JSON.stringify(f.events)).toContain("resume reply");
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

// spec: DMN-2032
test("Antigravity reads ACP thought_level options, applies session/set_config_option across per-turn pipes, and omits thinking when absent", async () => {
  await using f = await open("normal", "full", undefined, undefined, undefined, "low");
  expect(f.session.choices?.thinking).toBeDefined();
  expect(await f.session.choices?.thinking?.levels()).toEqual(["low", "medium", "high", "xhigh"]);
  expect((await f.session.choices?.current())?.thinkingLevel).toBe("low");
  await f.say("effort?");
  expect(await f.settled.next()).toBe(false);
  expect(JSON.stringify(f.events)).toContain("effort=low");

  // Between turns the ACP pipe is closed; changing the level must re-apply on the next turn's fresh pipe.
  const updated = await f.session.choices?.thinking?.set("xhigh");
  expect(updated?.thinkingLevel).toBe("xhigh");
  f.events.length = 0;
  await f.say("effort?");
  expect(await f.settled.next()).toBe(false);
  expect(JSON.stringify(f.events)).toContain("effort=xhigh");

  await expect(f.session.choices?.thinking?.set("bogus")).rejects.toMatchObject({ code: "bad_request" });

  await using rejecting = await open("reject-effort", "full");
  await expect(rejecting.session.choices?.thinking?.set("low")).rejects.toMatchObject({ code: "unsupported" });

  await using legacy = await open("no-effort", "full");
  expect(legacy.session.choices?.thinking).toBeUndefined();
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
