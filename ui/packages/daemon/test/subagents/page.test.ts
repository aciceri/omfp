// Pages of a subagent's transcript (`thread.subagent_messages`, DMN-1189): each read at most a page of bytes, `more`
// while the file has more, a line longer than a page left out, an unfinished last line left for the next read.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PAGE_BYTES, readPage, type SubagentMessagesPage } from "../../src/features/subagents.ts";

const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function sessionFile(content: string): string {
  const folder = mkdtempSync(join(tmpdir(), "omfp-subagent-page-"));
  folders.push(folder);
  const file = join(folder, "session.jsonl");
  writeFileSync(file, content);
  return file;
}

function line(text: string): string {
  return `${JSON.stringify({ type: "message", message: { role: "user", content: text } })}\n`;
}

function texts(page: SubagentMessagesPage): string[] {
  return page.messages.map((message) => (message.role === "user" ? String(message.content) : ""));
}

// spec: DMN-1189
test("a transcript is read a capped page at a time, following `nextByte` while there is `more`", async () => {
  const lines = Array.from({ length: 3_000 }, (_, index) => line(`${index} ${"x".repeat(1_000)}`));
  const content = lines.join("");
  const file = sessionFile(content);
  const read: string[] = [];
  let fromByte = 0;
  let pages = 0;
  for (;;) {
    const page = await readPage(file, fromByte);
    expect(page.nextByte - fromByte).toBeLessThanOrEqual(PAGE_BYTES);
    expect(page.nextByte).toBeGreaterThan(fromByte);
    read.push(...texts(page));
    fromByte = page.nextByte;
    pages += 1;
    if (page.more !== true) break;
  }
  expect(pages).toBeGreaterThanOrEqual(Math.ceil(content.length / PAGE_BYTES));
  expect(read).toEqual(lines.map((_, index) => `${index} ${"x".repeat(1_000)}`));
  expect(await readPage(file, fromByte)).toEqual({ messages: [], nextByte: fromByte });
});

// spec: DMN-1189
test("a line longer than a page is left out; an unfinished one waits for its end", async () => {
  const first = line("first");
  const huge = line("h".repeat(200));
  const file = sessionFile(`${first}${huge}${line("after")}{"type":"mess`);
  const one = await readPage(file, 0, 80);
  expect(texts(one)).toEqual(["first"]);
  expect(one.more).toBe(true);
  const skipped = await readPage(file, one.nextByte, 80);
  expect(skipped).toEqual({ messages: [], nextByte: first.length + huge.length, more: true });
  const after = await readPage(file, skipped.nextByte, 80);
  expect(texts(after)).toEqual(["after"]);
  expect(after.more).toBeUndefined();
  expect(await readPage(file, after.nextByte, 80)).toEqual({ messages: [], nextByte: after.nextByte });

  const unfinished = sessionFile(`${first}{"type":"message","message":${"z".repeat(200)}`);
  const page = await readPage(unfinished, first.length, 80);
  expect(page).toEqual({ messages: [], nextByte: first.length });
});
