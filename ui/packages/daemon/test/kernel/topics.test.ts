/** Resuming a window from a bounded log and routing its calls to the right owner (PRT-020–022, DMN-1721). */
import { expect, test } from "bun:test";
import { EventLog } from "../../src/kernel/event-log.ts";
import { Methods, Topics } from "../../src/kernel/registry.ts";

// spec: PRT-020, PRT-021, PRT-022
test("a reconnect gets exactly the missing suffix, or the whole state when a gap cannot be filled", () => {
  const log = new EventLog<number, number>("thread/t", "a", 0, (n, d) => n + d, 2);
  const from = (seq: number, epoch = "a") => {
    const { close, result, replay } = log.subscribe({ seq, epoch }, () => {});
    close();
    return { result, replay };
  };
  log.push(1);
  log.push(2);
  const held = log.tail;
  log.push(3);
  const snapshot = { result: { mode: "snapshot" as const, epoch: "a", seq: 3, state: 6 }, replay: [] };
  expect(from(0)).toEqual(snapshot);
  expect(from(4)).toEqual(snapshot);
  const frame = (seq: number) => JSON.stringify({ type: "event", topic: "thread/t", epoch: "a", seq, event: seq });
  for (const [seq, replay] of [
    [1, [frame(2), frame(3)]],
    [2, [frame(3)]],
    [3, []],
  ] as const) {
    expect(from(seq)).toEqual({ result: { mode: "replay", epoch: "a", fromSeq: seq + 1 }, replay });
  }
  log.newEpoch("b");
  expect(from(0)).toEqual({ result: { mode: "snapshot", epoch: "b", seq: 0, state: 6 }, replay: [] });
  expect(from(0, "b")).toEqual({ result: { mode: "replay", epoch: "b", fromSeq: 1 }, replay: [] });
  expect(held.map((item) => item.seq)).toEqual([1, 2]);
  expect(Object.isFrozen(held)).toBe(true);
  expect(Object.isFrozen(held[0])).toBe(true);
});

// spec: PRT-020, PRT-022
test("a replay scan sees exactly the retained events at its start even if the visitor changes the log", () => {
  const log = new EventLog<number, number>("thread/t", "e", 0, (n, d) => n + d, 2);
  log.push(1);
  log.push(2);
  const seen: number[] = [];
  log.visitRetained((event) => {
    seen.push(event);
    if (event === 1) log.push(3);
  });
  expect(seen).toEqual([1, 2]);
  log.visitRetained((event) => seen.push(event));
  expect(seen).toEqual([1, 2, 2, 3]);
});

// spec: PRT-020, PRT-022
test("a live-only topic retains nothing and encodes an event only when someone is listening", () => {
  let renders = 0;
  const event = {
    toJSON() {
      return ++renders;
    },
  };
  const log = new EventLog<typeof event, number>("index", "e", 0, (n) => n + 1, 0);
  log.push(event);
  expect(renders).toBe(0);
  expect(log.tail).toEqual([]);
  const frames: string[] = [];
  const from = log.subscribe({ epoch: "e", seq: 0 }, (s) => frames.push(s));
  expect(from.result).toEqual({ mode: "snapshot", epoch: "e", seq: 1, state: 1 });
  log.push(event);
  from.close();
  log.push(event);
  expect(frames).toHaveLength(1);
  expect(renders).toBe(1);
  expect(log.tail).toEqual([]);
});

// spec: PRT-020
test("a malformed subscription cannot reach a topic provider", async () => {
  const topics = new Topics(() => {});
  const seen: (string | undefined)[] = [];
  const log = topics.log("index", 0, (n) => n + 1);
  for (const prefix of ["", "thread/one"])
    expect(() => topics.define(prefix, () => log)).toThrow("invalid topic prefix");
  topics.define("thread", (id) => {
    seen.push(id);
    return log;
  });
  for (const name of ["thread/", "thread/t/child", "thread/bad id", "/t", "unknown"]) {
    await expect(topics.open(name)).rejects.toThrow("unknown topic");
  }
  await expect(topics.open("job/good")).rejects.toThrow("has no `job` topics");
  expect(seen).toEqual([]);
  expect(await topics.open("thread/t_1-x")).toBe(log);
  expect(seen).toEqual(["t_1-x"]);
});

// spec: DMN-1721
test("a method without a native stack still reports its defect once", async () => {
  const lines: string[] = [];
  const methods = new Methods((line) => lines.push(line));
  const defect = new Error("The completion could not be decoded.");
  delete defect.stack;
  methods.define("finish", () => {
    throw defect;
  });
  await expect(
    methods.call("finish", null, { client: "thread/t", connection: null, principal: { kind: "agent", threadId: "t" } }),
  ).rejects.toBe(defect);
  expect(lines).toEqual(["finish failed on a defect: Error: The completion could not be decoded."]);
});

// spec: PRT-020
test("a replay that cannot be encoded leaves no live listener behind", () => {
  const log = new EventLog<bigint, number>("thread/t", "e", 0, (n) => n + 1, 2);
  log.push(1n);
  expect(() => log.subscribe({ epoch: "e", seq: 0 }, () => {})).toThrow(TypeError);
  expect(log.followers).toBe(0);
});
