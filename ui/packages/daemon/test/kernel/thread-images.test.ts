// The images of a thread's topic by reference (DMN-1697): what `ThreadImages` does to the events before the topic gets
// them, without a daemon.

import { expect, test } from "bun:test";
import { emptyThreadState, reduce, type ThreadEvent, type ThreadState } from "@omfp/core";
import { EventLog } from "../../src/kernel/event-log.ts";
import { imageKey, ThreadImages } from "../../src/kernel/thread-images.ts";

const DATA = Buffer.from("png bytes").toString("base64");
const HASH = imageKey("image/png", DATA);
const URL = `/images/key/t1/${HASH}`;

// spec: DMN-1697
test("every image block of an event, at any depth, loses its data for a URL naming its hash", () => {
  const images = new ThreadImages("/images/key/t1");
  const event = {
    kind: "pi",
    event: {
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "read",
      result: {
        content: [
          { type: "text", text: "Read" },
          { type: "image", mimeType: "image/png", data: DATA },
        ],
      },
      isError: false,
    },
  } as ThreadEvent;
  expect(images.externalize(event)).toEqual({
    kind: "pi",
    event: {
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "read",
      result: {
        content: [
          { type: "text", text: "Read" },
          { type: "image", mimeType: "image/png", url: URL },
        ],
      },
      isError: false,
    },
  } as ThreadEvent);
  expect(images.get(HASH)).toEqual({ mimeType: "image/png", data: DATA });
  // The event as it came is left as it was.
  expect(JSON.stringify(event)).toContain(DATA);
});

const message = (data: string, mimeType = "image/png") => ({
  role: "user",
  content: [{ type: "image", mimeType, data }],
});

// spec: DMN-1697, PRT-020
test("a history reads replay only for retained images, whose bytes cannot change under the original URL", () => {
  const images = new ThreadImages("/images/key/t1");
  const state = emptyThreadState();
  let reads = 0;
  const log = {
    state,
    visitRetained() {
      reads++;
    },
  };
  images.retain(log, "history");
  expect(reads).toBe(0);
  const event = images.externalize({
    kind: "pi",
    event: { type: "message_end", message: message(DATA) },
  } as ThreadEvent);
  const held = images.get(HASH);
  if (!held) throw new Error("The topic must retain the image while a client can replay it.");
  expect(Reflect.set(held, "data", "other")).toBe(false);
  expect(Reflect.set(held, "mimeType", "text/plain")).toBe(false);
  images.retain(log, "pi");
  expect(reads).toBe(0);
  images.retain({ state, visitRetained: (visit) => visit(event) }, "history");
  expect(images.get(HASH)).toEqual({ data: DATA, mimeType: "image/png" });
  images.retain(log, "history");
  expect(reads).toBe(1);
  expect(images.get(HASH)).toBeUndefined();
  expect(held.data).toBe(DATA);
});

// spec: DMN-1697
test("an event without images is the same object; a legacy reference or malformed data stays as it is", () => {
  const images = new ThreadImages("/images/key/t1");
  const plain = { kind: "command_output", text: "done" } as ThreadEvent;
  expect(images.externalize(plain)).toBe(plain);
  const legacy = {
    kind: "history",
    session: { session_id: "s", resumed: true },
    messages: [{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "blob:sha256:abc" }] }],
  } as ThreadEvent;
  expect(images.externalize(legacy)).toBe(legacy);
  // Nor is what is not base64, with or without a colon.
  for (const data of ["%%%", "abc de", "a", "a==", "abc==", "abc\n", ""]) {
    const malformed = { kind: "pi", event: { type: "message_end", message: message(data) } } as ThreadEvent;
    expect(images.externalize(malformed)).toBe(malformed);
  }
  expect(images.size).toBe(0);
});

// spec: DMN-1697
test("after a history the images its state still shows stay, a kept call's nested result included", () => {
  const images = new ThreadImages("/images/key/t1");
  const shown = (data: string) => ({ type: "image", mimeType: "image/png", data });
  const other = Buffer.from("other").toString("base64");
  const push = (state: ThreadState, event: ThreadEvent) => reduce(state, images.externalize(event));
  const call = { role: "assistant", content: [{ type: "toolCall", id: "parent", name: "codemode", arguments: {} }] };
  let state = emptyThreadState();
  state = push(state, {
    kind: "pi",
    event: { type: "message_end", message: { role: "user", content: [shown(other)] } },
  } as ThreadEvent);
  // A call of the parent's script reads an image: its result is only in the nested run.
  state = push(state, {
    kind: "pi",
    event: {
      type: "tool_execution_start",
      toolCallId: "child",
      toolName: "read",
      parentToolCallId: "parent",
      args: {},
    },
  } as ThreadEvent);
  state = push(state, {
    kind: "pi",
    event: {
      type: "tool_execution_end",
      toolCallId: "child",
      toolName: "read",
      parentToolCallId: "parent",
      isError: false,
      result: { content: [shown(DATA)] },
    },
  } as ThreadEvent);
  expect(images.size).toBe(2);
  // A history with the parent's call but without the user's image.
  const history = { kind: "history", session: { session_id: "s", resumed: true }, messages: [call] } as ThreadEvent;
  state = push(state, history);
  images.retain({ state, visitRetained() {} }, history.kind);
  expect(JSON.stringify(state.tools)).toContain(URL);
  expect(images.get(HASH)?.data).toBe(DATA);
  expect(images.size).toBe(1);
  images.clear();
  expect(images.get(HASH)).toBeUndefined();
});

// spec: DMN-1697
test("a tool's successive image previews are not kept once neither the state nor the replay tail shows them", () => {
  const images = new ThreadImages("/images/key/t1");
  const log = new EventLog<ThreadEvent, ThreadState>("thread/t1", "e1", emptyThreadState(), reduce, 8);
  const push = (event: ThreadEvent) => {
    log.push(images.externalize(event));
    // As the thread does (`ThreadRuntime.push`).
    images.retain(log, event.kind);
  };
  push({
    kind: "pi",
    event: { type: "tool_execution_start", toolCallId: "c1", toolName: "screen", args: {} },
  } as ThreadEvent);
  let last = "";
  for (let frame = 0; frame < 500; frame++) {
    last = Buffer.from(`frame ${frame}`).toString("base64");
    push({
      kind: "pi",
      event: {
        type: "tool_execution_update",
        toolCallId: "c1",
        toolName: "screen",
        partialResult: { content: [{ type: "image", mimeType: "image/png", data: last }] },
      },
    } as ThreadEvent);
    // At most the images of the tail's events, and those of the last sweep's doubling.
    expect(images.size).toBeLessThanOrEqual(64);
  }
  const hash = imageKey("image/png", last);
  expect(images.get(hash)?.data).toBe(last);
});

// spec: DMN-1697
test("the same data under two MIME types gets two URLs, each answering its own type", () => {
  const images = new ThreadImages("/images/key/t1");
  const event = (mimeType: string) =>
    images.externalize({ kind: "pi", event: { type: "message_end", message: message(DATA, mimeType) } } as ThreadEvent);
  const urls = [event(""), event("image/png")].map(
    (externalized) => JSON.stringify(externalized).match(/"url":"([^"]+)"/)?.[1],
  );
  expect(urls).toEqual([`/images/key/t1/${imageKey(undefined, DATA)}`, URL]);
  expect(images.get(imageKey(undefined, DATA))?.mimeType).toBe("application/octet-stream");
  expect(images.get(HASH)?.mimeType).toBe("image/png");
});
