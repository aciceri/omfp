import { expect, test } from "bun:test";
import { Commit, reviewed, SwarmPlan, SwarmView, swarmStatus } from "@omfp/protocol";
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
