/** Bind verdicts and dependency reports to the reviewed commit (AGT-538, AGT-543, PRT-644, DMN-1752). */
import { expect, test } from "bun:test";
import { Commit, reviewed, SwarmPlan, SwarmView, swarmStatus } from "@omfp/protocol";
import { RequestBody } from "../../src/peer/protocol.ts";
import { control } from "../../src/swarm/control.ts";
import { message } from "../../src/swarm/message.ts";
import { begin, decide, finish, inbox } from "../../src/swarm/schedule.ts";

const base = Commit("1".repeat(40)),
  patch = Commit("2".repeat(40)),
  edit = Commit("3".repeat(40));
const tasks = [
  { id: "lead", goal: "Combine" },
  { id: "code", goal: "Fix the queue", parent: "lead", role: "writer" },
  { id: "review", goal: "Try to break it", parent: "code", role: "reviewer" },
];
const raw = {
  version: 1,
  requestId: "r",
  workspaceId: "b".repeat(26),
  access: "full",
  depth: 2,
  slots: 1,
  retries: 1,
  pool: [{ name: "pi", offer: "pi" }],
  tasks,
  target: { name: "team", suite: "fast", branch: "main", base, offer: "e".repeat(64) },
};

function complete(last: Commit, response: string) {
  let run = begin("test", SwarmPlan(raw), [{ kind: "pi", name: "pi" }]);
  let i = 0;
  for (const [id, commit] of [
    ["lead", undefined],
    ["code", patch],
    ["review", patch],
    ["code", last],
    ["lead", undefined],
  ] as const) {
    const issued = decide(run, [{ name: "pi", account: "pi", node: "local", slots: 1, nodeSlots: 1 }], [], {
      threadId: id,
      now: ++i,
      until: 100,
    });
    if (!issued?.ticket) throw new Error("Cannot issue the next turn");
    expect(issued.ticket.id).toBe(id);
    if (i === 4)
      expect(inbox(issued.run, id)).toEqual([{ id: "review", result: "done", text: response, commit: patch }]);
    run = finish(
      issued.run,
      issued.ticket,
      { kind: "done", text: id === "review" ? response : "ready", ...(commit && { commit }) },
      i,
    );
  }
  return run;
}
// spec: AGT-538, PRT-644
test("review covers one observed commit, never a later edit or an approval in quoted text", () => {
  const ok = complete(patch, `APPROVE ${patch}\nNo findings`);
  expect(reviewed(ok)).toEqual([patch]);
  expect(swarmStatus(ok)).toBe("running");
  const publication = { kind: "confirmed", from: base, commit: edit };
  expect(swarmStatus(SwarmView({ ...ok, publication }))).toBe("done");
  for (const bad of [
    complete(edit, `APPROVE ${patch}`),
    complete(patch, `APPROVE ${edit}`),
    complete(patch, `Rejected\nAPPROVE ${patch}`),
    complete(patch, `APPROVE ${patch} ?`),
  ]) {
    expect(reviewed(bad)).toBeUndefined();
    expect(() => SwarmView({ ...bad, publication })).toThrow();
  }
});
// spec: PRT-645, DMN-1748
test("a request to inspect a lost push reply preserves the exact commit and advances one revision", () => {
  const done = complete(patch, `APPROVE ${patch}`);
  const request = { action: "inspect", runId: done.runId } as const;
  expect(() => control(done, request)).toThrow(/unconfirmed/);
  const lost = SwarmView({ ...done, publication: { kind: "unconfirmed", from: base, commit: edit } });
  const checking = control(lost, request);
  expect(checking.publication).toEqual({ kind: "sending", from: base, commit: edit });
  expect(checking.revision).toBe(lost.revision + 1);
  expect(() => control(checking, request)).toThrow(/unconfirmed/);
});

// spec: PRT-644
test("review and publication cannot be smuggled into an ordinary or supervised run", () => {
  const { target, ...ordinary } = raw;
  expect(() => SwarmPlan(ordinary)).toThrow();
  expect(() => SwarmPlan({ ...raw, access: "supervised" })).toThrow();
  expect(() => SwarmPlan({ ...raw, tasks: [tasks[0], { ...tasks[2], parent: "lead" }] })).toThrow();
  expect(() => SwarmPlan({ ...raw, tasks: [{ ...tasks[0], role: "writer" }] })).toThrow();
  const view = begin("test", SwarmPlan(raw), [{ name: "pi", kind: "pi" }]);
  expect(() => SwarmView({ ...view, publication: { kind: "checking" } })).toThrow();
  expect(() => SwarmView({ ...view, jobs: view.jobs.map((j) => ({ ...j, commit: patch })) })).toThrow();
  expect(target.branch).toBe("main");
});

// spec: AGT-543
test("a sibling sees exactly the requested result and the observed patch, without other reports", () => {
  const follow = { id: "docs", parent: "lead", goal: "Describe the fix", after: ["code"] };
  const sibling = { id: "other", parent: "lead", goal: "Independent" };
  let run = begin("test", SwarmPlan({ ...raw, tasks: [...tasks, sibling, follow] }), [{ kind: "pi", name: "pi" }]);
  for (const [id, commit] of [
    ["lead", undefined],
    ["code", patch],
    ["review", patch],
    ["code", patch],
    ["other", undefined],
    ["docs", undefined],
  ] as const) {
    const next = decide(run, [{ name: "pi", account: "pi", node: "local", slots: 1, nodeSlots: 1 }], [], {
      threadId: id,
      now: 1,
      until: 100,
    });
    if (!next?.ticket) throw new Error("Missing sibling turn");
    expect(next.ticket.id).toBe(id);
    if (id === "docs") {
      const prompt = message(next.run, next.ticket);
      expect(prompt).toContain('"id":"code"');
      expect(prompt).toContain('"text":"code findings"');
      expect(prompt).toContain(`"commit":"${patch}"`);
      expect(prompt).not.toContain("other findings");
      expect(prompt).not.toContain("review findings");
    }
    run = finish(next.run, next.ticket, { kind: "done", text: `${id} findings`, ...(commit && { commit }) }, 2);
  }
});

// spec: AGT-543, DMN-1752
test("large child reports cross the real peer envelope in order without dropping or repeating a result", () => {
  const children = Array.from({ length: 63 }, (_, i) => ({ id: `agent-${i}`, parent: "lead", goal: "Test" }));
  const { target, ...ordinary } = raw;
  expect(target.name).toBe("team");
  let run = begin("test", SwarmPlan({ ...ordinary, tasks: [tasks[0], ...children] }), [{ kind: "pi", name: "pi" }]);
  const delivered: string[] = [];
  const text = "\x01".repeat(8192);
  for (let turn = 1; turn <= 128 && swarmStatus(run) !== "done"; turn++) {
    const next = decide(run, [{ name: "pi", account: "pi", node: "local", slots: 1, nodeSlots: 1 }], [], {
      threadId: `t${turn}`,
      now: 1,
      until: 100,
    });
    if (!next?.ticket) throw new Error("Missing turn");
    const { id, at, attempt } = next.ticket;
    if (id === "lead" && attempt > 1) {
      const brief = message(next.run, next.ticket);
      const frame = {
        version: 1,
        id: "trace",
        source: "laptop",
        project: "board",
        command: {
          action: "send",
          ticket: { task: id, thread: at.threadId, run: "test", attempt },
          grant: "e".repeat(64),
          until: 100,
          text: brief,
        },
      };
      expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(1024 * 1024);
      expect(RequestBody(frame).command.action).toBe("send");
      const batch = inbox(next.run, id);
      expect(batch.length).toBeGreaterThan(0);
      expect(brief).toContain(JSON.stringify(batch));
      delivered.push(...batch.map((r) => r.id));
    }
    run = finish(next.run, next.ticket, { kind: "done", text }, 2);
    run = SwarmView(JSON.parse(JSON.stringify(run)));
  }
  expect(delivered).toEqual(children.map((t) => t.id));
  expect(swarmStatus(run)).toBe("done");
});
