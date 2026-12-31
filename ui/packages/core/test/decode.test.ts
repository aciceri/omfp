// PRT-637. The decoders of structs said once (decode.ts): the type of what is decoded comes from the fields that decode it.

import { expect, test } from "bun:test";
import { decode } from "../src/index.ts";

const { arrayOf, decodeOrUndefined, int, maybe, num, oneOf, optional, str, struct, tagged, where } = decode;

const Status = tagged("state", {
  running: struct({ state: oneOf(["running"]) }),
  exited: struct({ state: oneOf(["exited"]), endedAt: num, code: maybe(int), signal: optional(int) }),
});
const Job = struct({ id: str, status: Status, lines: arrayOf(str), dropped: where(int, (made) => made >= 0) });
type Job = decode.Of<typeof Job>;

test("a struct said once decodes what has its fields, dropping what it does not name", () => {
  const job: Job = { id: "j1", status: { state: "exited", endedAt: 3, code: null }, lines: ["a"], dropped: 0 };
  // A `maybe` field keeps its `null`; a `null` of an `optional` one is that field left out.
  expect(decodeOrUndefined(Job, { ...job, status: { ...job.status, signal: null }, more: true })).toEqual(job);
  expect(decodeOrUndefined(Job, { ...job, status: { state: "exited", endedAt: 3 } })).toEqual({
    ...job,
    status: { state: "exited", endedAt: 3 },
  });
  expect(decodeOrUndefined(Job, { ...job, status: { state: "running", endedAt: "never" } })).toEqual({
    ...job,
    status: { state: "running" },
  });
  // @ts-expect-error: the type is the fields': `id` is a text.
  const wrong: Job = { ...job, id: 1 };
  void wrong;
});

test("a struct said once refuses a field of another type, however deep", () => {
  const job: Job = { id: "j1", status: { state: "exited", endedAt: 3 }, lines: ["a"], dropped: 0 };
  const wrong: unknown[] = [
    null,
    [],
    { ...job, id: 7 },
    { ...job, lines: ["a", 2] },
    { ...job, dropped: -1 },
    { ...job, dropped: 1.5 },
    { ...job, status: { state: "exited" } },
    { ...job, status: { state: "exited", endedAt: 3, code: "0" } },
    { ...job, status: { state: "paused" } },
    { ...job, status: { state: "toString" } },
    { ...job, status: "running" },
    { id: job.id, status: job.status, lines: job.lines },
  ];
  for (const value of wrong) expect(decodeOrUndefined(Job, value), JSON.stringify(value)).toBeUndefined();
  expect(decodeOrUndefined(Job, job)).toEqual(job);
});
