/** Native approval lifetime, duplicate answers, and changes while a sign-in check is running (DMN-1794). */
import { expect, test } from "bun:test";
import type { ThreadEvent } from "@omfp/core";
import { admission } from "../../src/native/account.ts";
import { Approvals, type Decision } from "../../src/native/approvals.ts";
import { RpcFailure } from "../../src/rpc.ts";

function fixture(deliver?: (decision: Decision) => void) {
  const events: ThreadEvent[] = [];
  const sent: Decision[] = [];
  const account = Promise.withResolvers<unknown>();
  let probes = 0;
  let problem: RpcFailure | undefined;
  const check = admission(
    "claude",
    {
      login: "original@example.invalid",
      authorize() {
        if (problem) throw problem;
      },
    },
    () => {
      probes++;
      return account.promise;
    },
  );
  const queue = new Approvals(check, (e) => events.push(e));
  function ask() {
    const cancel = queue.ask("Allow edit?", "Test", (decision) => {
      sent.push(decision);
      deliver?.(decision);
    });
    const question = events.at(-1);
    if (!cancel || question?.kind !== "interaction")
      throw new Error("The new test edit has no approval question. Cannot exercise the pending action.");
    return {
      cancel,
      answer: (confirmed = true) =>
        queue.answer({
          interactionId: question.request.id,
          response: { confirmed },
          resolution: { client: "window", by: "client" },
        }),
    };
  }
  return {
    queue,
    ask,
    sent,
    events,
    probes: () => probes,
    revoke(code = "conflict") {
      problem = new RpcFailure(code, "The test workspace cannot verify the profile.");
    },
    signIn(email = "original@example.invalid") {
      account.resolve({ email });
    },
  };
}

// spec: DMN-1794
test("a refusal ends the question even when no account can be checked", async () => {
  const f = fixture();
  const q = f.ask();
  f.revoke();
  const denial = q.answer(false);
  expect(f.probes()).toBe(0);
  await denial;
  expect(f.sent).toEqual(["deny"]);
  expect(f.events.at(-1)?.kind).toBe("interaction_resolved");
  await expect(q.answer()).rejects.toMatchObject({ code: "already_resolved" });
});

// spec: DMN-1794
test("a changed login denies supervised and unattended decisions, with an explanation for the window", async () => {
  const f = fixture();
  const supervised = f.ask().answer();
  const unattended = f.queue.automatic((decision) => f.sent.push(decision));
  f.signIn("other@example.invalid");
  await expect(supervised).rejects.toMatchObject({
    code: "unauthorized",
    details: { stage: "approval", reason: "sign-in" },
  });
  await unattended;
  expect(f.sent).toEqual(["deny", "deny"]);
  expect(f.events.map((e) => e.kind)).toEqual(["interaction", "interaction_cancelled"]);
});

// spec: DMN-1794
test.each(["stop", "withdraw", "revoke", "complete"] as const)(
  "a confirmation in progress is single-use, including on %s",
  async (change) => {
    const f = fixture();
    const question = f.ask();
    const first = question.answer();
    await expect(question.answer()).rejects.toMatchObject({ code: "already_resolved" });
    expect(f.probes()).toBe(1);
    expect(f.sent).toEqual([]);
    if (change === "stop") f.queue.clear();
    if (change === "withdraw") question.cancel();
    if (change === "revoke") f.revoke();
    if (change === "stop" || change === "withdraw") {
      await expect(first).rejects.toMatchObject({ code: "already_resolved" });
      f.signIn();
    } else {
      f.signIn();
      if (change === "revoke")
        await expect(first).rejects.toMatchObject({
          code: "conflict",
          details: { stage: "approval", reason: "profile" },
        });
      else await first;
    }
    question.cancel();
    f.queue.clear();
    await expect(question.answer()).rejects.toMatchObject({ code: "already_resolved" });
    expect(f.sent).toEqual([change === "complete" ? "allow" : change === "revoke" ? "deny" : "cancel"]);
    expect(f.events.map((e) => e.kind)).toEqual([
      "interaction",
      change === "complete" ? "interaction_resolved" : "interaction_cancelled",
    ]);
  },
);

// spec: DMN-1794
test("unattended decisions share the limit, stop without a window and release their reservations", async () => {
  const f = fixture();
  const decide = (decision: Decision) => {
    f.sent.push(decision);
  };
  const all = Array.from({ length: 17 }, () => f.queue.automatic(decide));
  expect(f.probes()).toBe(16);
  expect(f.sent).toEqual(["deny"]);
  f.queue.clear();
  await Promise.all(all);
  expect(f.sent.slice(1)).toEqual(Array(16).fill("cancel"));
  f.signIn();
  await f.queue.automatic(decide);
  expect(f.sent.slice(17)).toEqual(["allow"]);
  expect(f.events).toEqual([]);
});

// spec: DMN-1794
test("a failed delivery of the answer cannot spend a second decision", async () => {
  const failure = new RpcFailure(
    "thread_failed",
    "The test connection ended during the decision. Check the original session.",
  );
  const f = fixture(() => {
    throw failure;
  });
  const q = f.ask();
  f.signIn();
  await expect(q.answer()).rejects.toBe(failure);
  await expect(q.answer()).rejects.toMatchObject({ code: "already_resolved" });
  expect(f.sent).toEqual(["allow"]);
  expect(f.events.at(-1)?.kind).toBe("interaction_cancelled");
});

// spec: DMN-1794
test.each([
  ["conflict", "thread_failed", "conflict", "profile", "thread_failed"],
  ["conflict", "limit_reached", "conflict", "profile", "limit_reached"],
  ["unexpected_grant_code", "unexpected_delivery_code", "thread_failed", "unavailable", "unavailable"],
] as const)(
  "a grant failure (%s) and a failed refusal (%s) reach the owner without private details",
  async (grant, delivery, code, reason, refusal) => {
    const f = fixture(() => {
      throw new RpcFailure(delivery, "private fixture detail");
    });
    const q = f.ask();
    f.revoke(grant);
    f.signIn();
    const result = await q.answer().catch((error: unknown) => error);
    expect(result).toMatchObject({
      code,
      message: expect.stringMatching(/approval.*refusal/),
      details: { stage: "approval", reason, refusal },
    });
    expect(JSON.stringify(result)).not.toContain("private fixture detail");
    expect(f.sent).toEqual(["deny"]);
    await expect(q.answer()).rejects.toMatchObject({ code: "already_resolved" });
  },
);
