/** Run checks against a moving target and reconcile the exact commit (DMN-1745, PRT-642). */
import { expect, test } from "bun:test";
import { Commit, Publication, type Tested } from "@omfp/protocol";
import { type Integration, observe, publish } from "../../src/swarm/publish.ts";

const object = (n: number) => Commit(String(n).repeat(40));
const base = object(1),
  writer = object(2),
  advance = object(3),
  first = object(4),
  second = object(5);
function delivery() {
  const log: string[] = [];
  let head = base;
  const repo: Integration = {
    problem(op, cause) {
      expect(cause).toBeInstanceOf(Error);
      log.push(`lost ${op}`);
    },
    async tip() {
      return head;
    },
    async prepare(from, patches) {
      log.push(`merge ${from[0]}`);
      expect(patches).toEqual([writer]);
      return from === base ? first : second;
    },
    async check(commit) {
      log.push(`check ${commit[0]}`);
      return true;
    },
    async push({ from, commit }) {
      log.push(`push ${commit[0]}`);
      if (head !== from) throw new Error("another integration won the race");
      head = commit;
    },
  };
  let permitted = true;
  let saved: Tested | undefined;
  const send = () =>
    publish(repo, [writer], {
      current: () => permitted,
      record(value) {
        saved = value;
        log.push(`saved ${value.commit[0]}`);
      },
    });
  return {
    log,
    repo,
    send,
    revoke() {
      permitted = false;
    },
    advance() {
      head = advance;
    },
    receipt: () => saved,
  };
}
// spec: DMN-1745
test("only the combined commit checked against the latest target can be published", async () => {
  const d = delivery();
  const check = d.repo.check;
  d.repo.check = async (commit) => {
    const result = await check(commit);
    if (commit === first) d.advance();
    return result;
  };
  expect(await d.send()).toEqual({ kind: "confirmed", from: advance, commit: second });
  expect(d.log).toEqual(["merge 1", "check 4", "merge 3", "check 5", "saved 5", "push 5"]);
  expect(Object.isFrozen(d.receipt())).toBe(true);
});
// spec: DMN-1745
test("stop during checks, failed tests, and an unstable target never reach publication", async () => {
  for (const failure of ["stopped", "checks", "moved"] as const) {
    const d = delivery();
    let n = 0;
    if (failure === "moved") d.repo.tip = async () => (++n % 2 ? base : advance);
    d.repo.check = async () => {
      if (failure === "stopped") d.revoke();
      return failure !== "checks";
    };
    expect(await d.send()).toEqual({ kind: "failed", reason: failure });
    expect(d.receipt()).toBeUndefined();
    expect(d.log.length).toBeLessThanOrEqual(3);
    expect(d.log.some((line) => line.startsWith("push"))).toBe(false);
  }
});
// spec: DMN-1745
test("a lost acknowledgement only permits a read, even after restart", async () => {
  for (const received of [true, false]) {
    const d = delivery();
    const push = d.repo.push;
    d.repo.push = async (planned) => {
      if (received) await push(planned);
      else d.advance();
      throw new Error("reply lost");
    };
    const result = await d.send();
    expect(result).toEqual({ kind: received ? "confirmed" : "unconfirmed", from: base, commit: first });
    const saved = d.receipt();
    if (!saved || "patches" in result) throw new Error("No saved intent survived dispatch");
    d.repo.push = async () => {
      throw new Error("recovery cannot send");
    };
    expect(await observe(d.repo, saved)).toEqual(result);
    expect(d.log.filter((l) => l.startsWith("push"))).toHaveLength(Number(received));
    d.repo.tip = async () => {
      throw new Error("offline");
    };
    expect(await observe(d.repo, saved)).toMatchObject({ kind: "unconfirmed" });
    expect(d.log.slice(-2)).toEqual(["lost push", "lost inspect"]);
  }
});
// spec: PRT-642
test("Git names, abbreviations, null IDs and mixed object formats are not publication evidence", () => {
  for (const invalid of ["HEAD", "deadbeef", "0".repeat(40), `${base}\n`, "x".repeat(40)])
    expect(() => Commit(invalid)).toThrow();
  expect(Commit("f".repeat(64))).toHaveLength(64);
  for (const commit of [base, "f".repeat(64)])
    expect(() => Publication({ kind: "confirmed", from: base, commit })).toThrow();
  expect(() => Publication({ kind: "confirmed", from: base, commit: first, secret: "extra" })).toThrow();
});

// spec: DMN-1745, DMN-1779
test("a missing merge and an unchanged destination produce no candidate or push", async () => {
  for (const result of [undefined, base]) {
    const d = delivery();
    d.repo.prepare = async () => result;
    expect(await d.send()).toEqual({ kind: "failed", reason: "conflict" });
    expect(d.log).toEqual([]);
    expect(d.receipt()).toBeUndefined();
  }
});

// spec: DMN-1745, DMN-1779
test("only an actual conflict or failed check returns evidence for one repair", async () => {
  for (const result of ["empty", "conflict", "checks", "success"] as const) {
    const d = delivery();
    const claim = { current: () => true, record: () => d.log.push("intent"), repair: true };
    d.repo.prepare = async () => (result === "conflict" ? undefined : result === "empty" ? base : first);
    d.repo.check = async () => result !== "checks";
    const receipt = await publish(d.repo, [writer], claim);
    if (result === "conflict") expect(receipt).toEqual({ kind: "conflict", from: base, patches: [writer] });
    if (result === "checks")
      expect(receipt).toEqual({ kind: "checks", from: base, candidate: first, patches: [writer] });
    if (result === "empty") expect(receipt).toEqual({ kind: "failed", reason: "conflict" });
    if (result === "success") expect(receipt).toEqual({ kind: "confirmed", from: base, commit: first });
    expect(d.log).toEqual(result === "success" ? ["intent", "push 4"] : []);
  }
  expect(
    await publish(delivery().repo, [], {
      current: () => true,
      record: () => {
        throw new Error("Unreviewed push");
      },
    }),
  ).toEqual({ kind: "failed", reason: "review" });
});

// spec: DMN-1745
test("losing the grant at each boundary prevents the next effect", async () => {
  for (const stop of ["read", "merge", "test", "recheck"] as const) {
    const d = delivery();
    const log: string[] = [];
    const step = (name: string) => {
      log.push(name);
      if (name === stop) d.revoke();
    };
    d.repo.tip = async () => {
      step(log.length ? "recheck" : "read");
      return base;
    };
    d.repo.prepare = async () => {
      step("merge");
      return first;
    };
    d.repo.check = async () => {
      step("test");
      return true;
    };
    expect(await d.send()).toEqual({ kind: "failed", reason: "stopped" });
    expect(log.at(-1)).toBe(stop);
    expect(d.log).toEqual([]);
    expect(d.receipt()).toBeUndefined();
  }
});
