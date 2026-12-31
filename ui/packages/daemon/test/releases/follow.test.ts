// The follower's policy by itself, then generated histories of a made-up installation: a trunk that moves, goes
// away and comes back, people who apply trials and undo, installations that change, heads that make no release. Each
// look is compared with a model that knows programs only, not releases.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotReleased } from "../../src/releases/evolve.ts";
import {
  ATTEMPTS,
  decide,
  type Followed,
  type Following,
  look,
  type Outcome,
  type Running,
  readFollowed,
  writeFollowed,
} from "../../src/releases/follow.ts";
import { releasesDir } from "../../src/releases/store.ts";

const H = (n: number): string => n.toString(16).padStart(40, "0");
const HOUR = 3_600_000;
const TRIAL = 4 * HOUR;
const at = (outcome: Outcome, head = H(1), base = "base"): Followed => ({ head, base, outcome, at: "t" });
const runs = (release: string | null, trialSince: number | null = null): Running => ({ release, trialSince });

// spec: DMN-2137
test("a head is dealt with when it is the first, when the trunk moved and when the installation changed", () => {
  const applied = at({ kind: "applied", release: "r1" });
  expect(decide(H(1), "base", null, runs(null), 0, TRIAL)).toEqual({ kind: "handle" });
  expect(decide(H(1), "base", applied, runs("r1"), 0, TRIAL)).toEqual({ kind: "rest" });
  expect(decide(H(2), "base", applied, runs("r1"), 0, TRIAL)).toEqual({ kind: "handle" });
  expect(decide(H(1), "other", applied, runs(null), 0, TRIAL)).toEqual({ kind: "handle" });
  expect(decide(H(1), "base", at({ kind: "installation" }), runs(null), 0, TRIAL)).toEqual({ kind: "rest" });
});

// spec: DMN-2138
test("a blocked head is left alone, a failed one is tried three times and no more", () => {
  expect(decide(H(1), "base", at({ kind: "blocked", reason: "x" }), runs(null), 0, TRIAL)).toEqual({ kind: "rest" });
  for (let attempts = 1; attempts < ATTEMPTS; attempts++) {
    const failed = at({ kind: "failed", reason: "x", attempts });
    expect(decide(H(1), "base", failed, runs(null), 0, TRIAL)).toEqual({ kind: "handle" });
  }
  const held = at({ kind: "failed", reason: "x", attempts: ATTEMPTS });
  expect(decide(H(1), "base", held, runs(null), 0, TRIAL)).toEqual({ kind: "rest" });
  expect(decide(H(2), "base", held, runs(null), 0, TRIAL)).toEqual({ kind: "handle" });
});

// spec: DMN-2139
test("what a person applied stays until the trunk moves, and a trial until its time is over", () => {
  const applied = at({ kind: "applied", release: "r1" });
  // An undo, or another release applied by hand: not the head's, and no trial.
  expect(decide(H(1), "base", applied, runs("r0"), 10 * TRIAL, TRIAL)).toEqual({ kind: "rest" });
  expect(decide(H(1), "base", applied, runs(null), 10 * TRIAL, TRIAL)).toEqual({ kind: "rest" });
  // A trial: one millisecond short of its time, then at its time.
  expect(decide(H(1), "base", applied, runs("trial", 1_000), 1_000 + TRIAL - 1, TRIAL)).toEqual({ kind: "rest" });
  expect(decide(H(1), "base", applied, runs("trial", 1_000), 1_000 + TRIAL, TRIAL)).toEqual({
    kind: "return",
    target: "r1",
  });
  // What the head gave decides where a trial goes back to.
  for (const outcome of [
    { kind: "installation" },
    { kind: "blocked", reason: "x" },
    { kind: "failed", reason: "x", attempts: ATTEMPTS },
  ] satisfies Outcome[]) {
    expect(decide(H(1), "base", at(outcome), runs("trial", 0), TRIAL, TRIAL)).toEqual({ kind: "return", target: null });
  }
  // A trial of exactly the head's program is the head's release: nothing to go back to.
  expect(decide(H(1), "base", applied, runs("r1", 0), 10 * TRIAL, TRIAL)).toEqual({ kind: "rest" });
  // No time at all: over at the next look.
  expect(decide(H(1), "base", applied, runs("trial", 5), 5, 0)).toEqual({ kind: "return", target: "r1" });
});

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// spec: DMN-2137
test("the last head dealt with is kept whole, and a file that does not fit starts over", () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-followed-")));
  made.push(dataDir);
  expect(readFollowed(dataDir)).toBeNull();
  mkdirSync(releasesDir(dataDir));
  const outcomes: Outcome[] = [
    { kind: "applied", release: "20261225-000001-0123abcd" },
    { kind: "installation" },
    { kind: "blocked", reason: "other dependencies" },
    { kind: "failed", reason: "boom", attempts: 1 },
    { kind: "failed", reason: "boom", attempts: 2 },
  ];
  for (const outcome of outcomes) {
    const followed = { head: H(7), base: "b".repeat(64), outcome, at: "2026-12-31T00:00:00.000Z" };
    writeFollowed(dataDir, followed);
    expect(readFollowed(dataDir)).toEqual(followed);
  }
  const file = join(releasesDir(dataDir), "trunk.json");
  const whole: Followed = { head: H(7), base: "b", at: "t", outcome: { kind: "installation" } };
  const unfit: unknown[] = [
    null,
    [],
    7,
    { ...whole, head: "main" },
    { ...whole, head: 7 },
    { ...whole, base: 7 },
    { ...whole, at: 7 },
    { ...whole, outcome: { kind: "applied" } },
    { ...whole, outcome: { kind: "blocked" } },
    { ...whole, outcome: { kind: "failed", reason: "x", attempts: 0 } },
    { ...whole, outcome: { kind: "failed", reason: "x" } },
    { ...whole, outcome: { kind: "other" } },
    { ...whole, outcome: 7 },
  ];
  writeFileSync(file, JSON.stringify(whole));
  expect(readFollowed(dataDir)).toEqual(whole);
  for (const value of unfit) {
    writeFileSync(file, JSON.stringify(value));
    expect(readFollowed(dataDir), JSON.stringify(value)).toBeNull();
  }
  writeFileSync(file, "{");
  expect(readFollowed(dataDir)).toBeNull();
});

/** How a head's program behaves when a release is made of it. */
type Makes = "release" | "blocked" | "breaks";

/** A made-up installation: everything a look can touch, in memory. */
class World {
  now = 0;
  reachable = true;
  base = "p0";
  head = H(1);
  /** Each commit's program, and how making a release of each program goes. */
  readonly programs = new Map<string, string>([[H(1), "p0"]]);
  readonly behaviour = new Map<string, Makes>([["p0", "release"]]);
  /** The releases on disk: which installation each was made over, its program, and whether it is a trial. */
  readonly releases = new Map<string, { base: string; program: string; trial: boolean; since: number }>();
  current: string | null = null;
  followed: Followed | null = null;
  /** Every release made, as `head/base`. */
  readonly makes: string[] = [];
  private serial = 0;

  stage(program: string, trial: boolean): string {
    const id = `r${++this.serial}`;
    this.releases.set(id, { base: this.base, program, trial, since: this.now });
    return id;
  }

  /** The program that runs. */
  get program(): string {
    const release = this.current === null ? undefined : this.releases.get(this.current);
    return release === undefined ? this.base : release.program;
  }

  get following(): Following {
    return {
      trunk: {
        head: async () =>
          this.reachable ? { kind: "head", commit: this.head } : { kind: "unreachable", detail: "no route" },
        checkout: async () => undefined,
        subject: async () => "a change",
      },
      base: this.base,
      trialMs: TRIAL,
      now: () => this.now,
      running: () => {
        const release = this.current === null ? undefined : this.releases.get(this.current);
        return { release: this.current, trialSince: release?.trial ? release.since : null };
      },
      followed: () => this.followed,
      remember: (followed) => {
        this.followed = followed;
      },
      has: (id) => this.releases.has(id),
      // The stand-in for a checkout: the folder's digest is the head's program.
      digest: async () => this.programs.get(this.head) ?? "?",
      kept: async (digest) =>
        [...this.releases].find(([, release]) => release.base === this.base && release.program === digest)?.[0],
      make: async (_folder, commit) => {
        const program = this.programs.get(commit) ?? "?";
        this.makes.push(`${commit}/${this.base}`);
        const behaves = this.behaviour.get(program);
        if (behaves === "blocked") throw new NotReleased("These sources need other dependencies.");
        if (behaves === "breaks") throw new Error("the disk is full");
        return this.stage(program, false);
      },
      apply: async (target) => {
        if (target !== null && !this.releases.has(target)) throw new Error(`no release ${target}`);
        this.current = target;
      },
      scratch: (work) => work("/nowhere"),
    };
  }
}

/** What the specification says runs, in programs: the model keeps no releases and no attempts beyond a count. */
class Model {
  /** The head and installation last dealt with, and what they gave: a program, or nothing that runs. */
  dealt: { head: string; base: string; gave: string | null; failures: number; open: boolean } | null = null;
  /** What runs: a program, and since when it is a trial. */
  program = "p0";
  trialSince: number | null = null;

  look(world: World): void {
    if (!world.reachable) return;
    const program = world.programs.get(world.head) ?? "?";
    const fresh = this.dealt === null || this.dealt.head !== world.head || this.dealt.base !== world.base;
    if (fresh || this.dealt?.open) {
      const failures = fresh ? 0 : (this.dealt?.failures ?? 0);
      const behaves = world.behaviour.get(program);
      const kept = [...world.releases.values()].some((r) => r.base === world.base && r.program === program);
      if (program === world.base || kept || behaves === "release") {
        this.dealt = { head: world.head, base: world.base, gave: program, failures, open: false };
        this.program = program;
        this.trialSince = null;
      } else if (behaves === "blocked") {
        this.dealt = { head: world.head, base: world.base, gave: null, failures, open: false };
      } else {
        this.dealt = { head: world.head, base: world.base, gave: null, failures: failures + 1, open: failures + 1 < 3 };
      }
      return;
    }
    const gave = this.dealt?.gave ?? world.base;
    if (this.trialSince !== null && this.program !== gave && world.now - this.trialSince >= TRIAL) {
      this.program = gave;
      this.trialSince = null;
    }
  }
}

// spec: DMN-2139
test("a trial whose time is over gives way to the head's release, made anew when it was deleted meanwhile", async () => {
  const world = new World();
  world.head = H(2);
  world.programs.set(H(2), "p1");
  world.behaviour.set("p1", "release");
  expect(await look(world.following)).toMatchObject({ kind: "handled", followed: { outcome: { kind: "applied" } } });
  const first = world.current ?? "";
  world.current = world.stage("t1", true);
  world.now = TRIAL;
  expect(await look(world.following)).toEqual({ kind: "returned", head: H(2), target: first });
  expect(world.current).toBe(first);
  expect(world.makes).toHaveLength(1);

  // Another trial; meanwhile the head's release is deleted, as the daemon deletes old ones.
  world.current = world.stage("t2", true);
  world.releases.delete(first);
  world.now = 2 * TRIAL;
  const again = await look(world.following);
  expect(again).toMatchObject({ kind: "handled", followed: { head: H(2), outcome: { kind: "applied" } } });
  expect(world.makes).toHaveLength(2);
  expect(world.program).toBe("p1");
});

/** A small generator of the same numbers for the same seed. */
function random(seed: number): (below: number) => number {
  let state = seed >>> 0;
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

// spec: DMN-2137, DMN-2138, DMN-2139
test("generated histories: after every look the program the specification names runs", async () => {
  const seen = {
    moved: 0,
    offline: 0,
    trials: 0,
    expired: 0,
    undone: 0,
    reinstalled: 0,
    blocked: 0,
    held: 0,
    reused: 0,
    deleted: 0,
  };
  for (let seed = 1; seed <= 400; seed++) {
    const pick = random(seed);
    const world = new World();
    const model = new Model();
    const trace: string[] = [];
    let commits = 1;
    /** The releases made since the head or the installation last changed. */
    let episode = 0;
    for (let step = 0; step < 40; step++) {
      const command = pick(15);
      if (command <= 1) {
        // The trunk moves: to a new program, to one seen before, or to a commit that leaves the program alone.
        const program = pick(4) === 0 ? (world.programs.get(world.head) ?? "p0") : `p${pick(6)}`;
        if (!world.behaviour.has(program)) {
          world.behaviour.set(program, (["release", "release", "blocked", "breaks"] as const)[pick(4)] ?? "release");
        }
        world.head = H(++commits);
        world.programs.set(world.head, program);
        episode = world.makes.length;
        trace.push(`move ${commits}=${program}(${world.behaviour.get(program)})`);
        seen.moved++;
      } else if (command === 2) {
        world.reachable = !world.reachable;
        trace.push(world.reachable ? "online" : "offline");
        if (!world.reachable) seen.offline++;
      } else if (command === 3 || command === 4) {
        // A person tries code that is on no trunk.
        world.current = world.stage(`t${step}`, true);
        model.program = `t${step}`;
        model.trialSince = world.now;
        trace.push(`trial t${step}`);
        seen.trials++;
      } else if (command === 5) {
        // A person goes back: to the installation, or to a kept release that is no trial.
        const kept = [...world.releases].filter(([, r]) => r.base === world.base && !r.trial);
        const target = kept[pick(kept.length + 1)];
        world.current = target === undefined ? null : target[0];
        model.program = world.program;
        model.trialSince = null;
        trace.push(`undo to ${world.current}`);
        seen.undone++;
      } else if (command === 6) {
        // Another installation: the launcher runs it, and what was made over the old one is not offered.
        world.base = `p${pick(6)}`;
        world.current = null;
        model.program = world.base;
        model.trialSince = null;
        episode = world.makes.length;
        trace.push(`install ${world.base}`);
        seen.reinstalled++;
      } else if (command === 14) {
        // The daemon deletes a release nothing uses, as it does with old ones.
        const spare = [...world.releases].filter(([id, r]) => id !== world.current && !r.trial);
        const gone = spare[pick(spare.length + 1)];
        if (gone !== undefined) {
          world.releases.delete(gone[0]);
          // What is made again because it was deleted is no second try.
          episode = world.makes.length;
          trace.push(`delete ${gone[0]}`);
          seen.deleted++;
        }
      } else if (command >= 7 && command <= 9) {
        world.now += pick(8) * HOUR;
        trace.push(`wait until ${world.now / HOUR} h`);
      } else {
        const before = { current: world.current, followed: world.followed, releases: world.releases.size };
        const makes = world.makes.length;
        const program = world.programs.get(world.head) ?? "?";
        const kept = [...world.releases.values()].some((r) => r.base === world.base && r.program === program);
        const wasTrial = model.trialSince !== null;
        // The model first, from the world as it is before the look.
        model.look(world);
        const looked = await look(world.following);
        trace.push(`look -> ${looked.kind}`);
        const told = `seed ${seed}: ${trace.join("; ")}`;
        expect(world.program, told).toBe(model.program);
        if (!world.reachable) {
          expect(looked.kind, told).toBe("unreachable");
          expect({ current: world.current, followed: world.followed, releases: world.releases.size }, told).toEqual(
            before,
          );
          continue;
        }
        // Nothing is made that is already there, and nothing of the installation's own program.
        if (kept || program === world.base) expect(world.makes.length, told).toBe(makes);
        if (kept && looked.kind === "handled") seen.reused++;
        // A head that makes no release is made once for an installation, a failing one three times at most.
        const behaves = world.behaviour.get(program);
        expect(world.makes.length - episode, told).toBeLessThanOrEqual(behaves === "breaks" ? ATTEMPTS : 1);
        const outcome = world.followed?.outcome;
        if (looked.kind === "handled" && outcome?.kind === "blocked") seen.blocked++;
        if (looked.kind === "handled" && outcome?.kind === "failed" && outcome.attempts === ATTEMPTS) seen.held++;
        if (wasTrial && looked.kind === "returned") seen.expired++;
        // A look that found nothing to do leaves no trial running past its time, unless it is the head's own program.
        const release = world.current === null ? undefined : world.releases.get(world.current);
        if (looked.kind === "rested" && release?.trial && release.program !== program) {
          expect(world.now - release.since, told).toBeLessThan(TRIAL);
        }
      }
    }
  }
  // The histories reached what they are meant to reach.
  for (const [what, count] of Object.entries(seen))
    expect(count, `${what} of ${JSON.stringify(seen)}`).toBeGreaterThan(20);
});
