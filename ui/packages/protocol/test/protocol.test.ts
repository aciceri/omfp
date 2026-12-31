import { describe, expect, test } from "bun:test";
import {
  ERROR_CODES,
  formatTopic,
  INDEX_TOPIC,
  jobTopic,
  METHODS,
  type ParamsOf,
  PROTOCOL_VERSION,
  parseTopic,
  terminalTopic,
  threadTopic,
  viewsTopic,
} from "../src/index.ts";
import { WIRE_NAMES } from "./wire-names.ts";

describe("topics", () => {
  // spec: PRT-040, PRT-041, PRT-135
  test("round trip through their names", () => {
    const cases = [
      [{ kind: "index" }, "index"],
      [{ kind: "thread", id: "01J0THREAD" }, "thread/01J0THREAD"],
      [{ kind: "views", id: "01J0WS" }, "views/01J0WS"],
      [{ kind: "job", id: "01J0JOB" }, "job/01J0JOB"],
      [{ kind: "terminal", id: "01J0TERMINAL" }, "terminal/01J0TERMINAL"],
    ] as const;
    for (const [topic, name] of cases) {
      expect(formatTopic(topic)).toBe(name);
      expect(parseTopic(name)).toEqual(topic);
    }
    expect(INDEX_TOPIC).toBe("index");
    expect(threadTopic("01J0THREAD")).toBe("thread/01J0THREAD");
    expect(viewsTopic("01J0WS")).toBe("views/01J0WS");
    expect(jobTopic("01J0JOB")).toBe("job/01J0JOB");
    expect(terminalTopic("01J0TERMINAL")).toBe("terminal/01J0TERMINAL");
  });

  // spec: PRT-135
  test("malformed names are rejected", () => {
    const names = [
      "",
      "index/",
      "index/1",
      "thread",
      "thread/",
      "thread/a/b",
      "thread/a b",
      "Thread/01J",
      "threads/01J",
      "repo/01J",
      "workspace/01J",
      "terminal",
      "/01J",
      " index",
    ];
    for (const name of names) {
      expect(parseTopic(name)).toBeUndefined();
    }
  });
});

describe("method table", () => {
  test("lists every method once and types the params", () => {
    expect(new Set(METHODS).size).toBe(METHODS.length);
    // @ts-expect-error: `text` is required by `thread.prompt`.
    const missing: ParamsOf<"thread.prompt"> = { threadId: "01J" };
    void missing;
  });
});

describe("the names of a protocol version", () => {
  // spec: PRT-636
  test("are the ones recorded for it, and every earlier version keeps its record", () => {
    const how =
      "a name was added, removed or renamed: add a new name to test/wire-names.ts; to remove or rename one, raise " +
      "PROTOCOL_VERSION and record the new version's names, since clients of this version rely on the old ones";
    const now: { methods: string[]; errors: string[] } = { methods: [...METHODS], errors: [...ERROR_CODES] };
    const recorded = WIRE_NAMES[PROTOCOL_VERSION];
    expect(now, how).toEqual({ methods: [...(recorded?.methods ?? [])], errors: [...(recorded?.errors ?? [])] });
    const versions = Array.from({ length: PROTOCOL_VERSION }, (_, index) => String(index + 1));
    expect(Object.keys(WIRE_NAMES), "one record for each version up to this one").toEqual(versions);
  });
});
