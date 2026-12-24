// DMN-1770. Hold a real workspace reply across the point where its authority expires.
import { afterEach, expect, test } from "bun:test";
import { ApprovalDecision, DECIDE_METHOD } from "../../src/agent/approval.ts";
import type { Permit } from "../../src/agent/tasks.ts";
import { WorkspaceMethods } from "../../src/contracts.ts";
import { approvalMode, grantedMode, rememberApprovalMode } from "../../src/features/approvals.ts";
import { within } from "../kernel/support.ts";
import { lifecycle } from "../lifecycle/support.ts";
import { cleanup } from "../threads/support.ts";

afterEach(cleanup);

async function reserved() {
  const { k, workspaceId } = await lifecycle({
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
  });
  const threadId = "A".repeat(26);
  const thread = k.threads.create({ workspaceId, client: "test", reservation: { runId: "swarm", threadId } });
  const workspace = thread.workspace;
  await workspace.eval({
    code: `
    ctx.on("tool/before", ({tool})=>tool === "question" ? {ask:"Confirm?"} : undefined);
    ctx.agents.tool({name:"pick",description:"Inspect a record",parameters:{type:"object"},
      readOnly:()=>true,run:()=>({content:[]})});
  `,
  });
  const stop = new AbortController();
  let asked = 0;
  const permit: Permit = {
    pool: [],
    signal: stop.signal,
    current: () => !stop.signal.aborted,
    requireInput() {
      asked++;
    },
    pending: () => [],
    delegate: () => [],
  };
  return {
    k,
    thread,
    stop,
    workspace,
    asked: () => asked,
    start: (text = "hello") => thread.dispatch("swarm", permit, { text, when: "alone" }),
    decide: async (tool: string, caller = threadId) =>
      ApprovalDecision(
        await k.methods.call(
          DECIDE_METHOD,
          { threadId, tool, args: {} },
          {
            client: "test",
            connection: null,
            principal: { kind: "agent", threadId: caller },
          },
        ),
      ),
  };
}

// spec: DMN-1777
test.each(["worker", "task"])("a waiting evaluation belongs to just one %s", async (change) => {
  const { thread, workspace, start, stop } = await reserved();
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<unknown>();
  const send = workspace.callHost.bind(workspace);
  workspace.callHost = async (...args) => {
    if (args[0] !== WorkspaceMethods.eval) return send(...args);
    waiting.resolve();
    await release.promise;
    const answer = send(...args);
    void answer.then(finished.resolve, finished.resolve);
    return answer;
  };
  const code = 'ctx.methods.define("lost", () => null);';
  try {
    await start(`raw kernel.workspace_eval ${JSON.stringify({ code })}`);
    await within("waiting for workspace startup", waiting.promise);
    if (change === "worker") {
      await thread.stop();
      await thread.start();
    } else stop.abort();
  } finally {
    release.resolve();
  }
  expect(await within("the evaluation decision", finished.promise)).toMatchObject({ code: "unauthorized" });
  expect(workspace.methods()).not.toContain("lost");
  await workspace.eval({ code });
  expect(workspace.methods()).toContain("lost");
});

// spec: DMN-1770, DMN-956
test("only the holder can ask and only a managed full turn reports a blocking question", async () => {
  const { k, thread, asked, start, decide } = await reserved();
  await expect(decide("pick", "B".repeat(26))).rejects.toMatchObject({ code: "unauthorized" });
  expect(grantedMode(k, thread)).toBeUndefined();
  expect(approvalMode(k, thread.id)).toBe("always-ask");
  expect((await decide("pick")).decision).toBe("deny");
  rememberApprovalMode(k, thread.id, "always-ask");
  expect((await decide("pick")).decision).toBe("deny");
  await start();
  expect((await decide("question")).decision).toEqual({ ask: "Confirm?" });
  expect((await decide("pick")).readOnly).toBe(true);
  expect(asked()).toBe(0);
  rememberApprovalMode(k, thread.id, "yolo");
  expect((await decide("pick")).decision).toBe("allow");
  expect(asked()).toBe(0);
  expect((await decide("question")).decision).toBe("deny");
  expect(asked()).toBe(1);
});

// spec: DMN-1770, DMN-1214
test.each(["stop", "change", "reload", "unavailable"])(
  "a read-only check cannot outlive the policy that asked for it (%s)",
  async (action) => {
    const { k, thread, workspace, stop, start, decide } = await reserved();
    rememberApprovalMode(k, thread.id, "always-ask");
    await start();
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const call = workspace.callHost.bind(workspace);
    workspace.callHost = async (...args) => {
      const result = await call(...args);
      if (args[0] === WorkspaceMethods.toolReadOnly) {
        expect(result).toBe(true);
        ready.resolve();
        await release.promise;
        if (action === "unavailable") throw new Error("read-only decision unavailable");
      }
      return result;
    };
    const lookup = decide("pick");
    try {
      await within("read-only reply", ready.promise);
      if (action === "stop") stop.abort();
      if (action === "change") {
        rememberApprovalMode(k, thread.id, "write");
        rememberApprovalMode(k, thread.id, "always-ask");
      }
      if (action === "reload") await workspace.eval({ code: 'ctx.on("tool/before", () => "deny");' });
    } finally {
      release.resolve();
    }
    const answer = await lookup;
    expect(answer.decision).toBe(action === "unavailable" ? "allow" : "deny");
    expect(answer.readOnly).toBeUndefined();
    expect(answer.mode).toBe("always-ask");
  },
);

// spec: DMN-1770
test("the native thread's summary follows its profile and an invalid Pi row grants nothing", async () => {
  const { k, workspaceId } = await lifecycle({});
  for (const access of ["full", "supervised"] as const) {
    const thread = k.threads.create({
      workspaceId,
      client: "test",
      harness: {
        version: 1,
        revision: "e".repeat(64),
        identity: {
          kind: "claude",
          node: "local",
          id: "a",
          account: "office",
          access,
          tools: "omfp",
          checksLogin: true,
        },
      },
    });
    expect(approvalMode(k, thread.id)).toBe(access === "full" ? "yolo" : "always-ask");
    expect(thread.summary().approvalMode).toBe(access === "full" ? undefined : "always-ask");
  }
  const ordinary = k.threads.create({ workspaceId, client: "test" });
  expect(grantedMode(k, ordinary)).toBe("yolo");
  k.store.db
    .query("INSERT OR REPLACE INTO thread_approvals (thread_id,mode) VALUES (?,?)")
    .run(ordinary.id, "unsupported");
  expect(grantedMode(k, ordinary)).toBeUndefined();
  expect(approvalMode(k, ordinary.id)).toBe("always-ask");
});
