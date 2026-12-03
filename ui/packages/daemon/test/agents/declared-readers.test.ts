// File readers of init files (`ctx.agents.reader`) through the whole daemon with its real hosts (pi sessions on the
// scripted model of `faux-tools.ts`): `read` of a file whose extension a reader declares runs its code in the workspace
// host, `<file>:<selector>` naming something inside; the core pages the text unless the reader did; `raw: true`, other
// extensions and missing files read as pi does; malformed declarations fail; `read`'s description names the readers;
// aborting the turn aborts the running read.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until, within } from "../kernel/support.ts";
import { type Agents, agents, answer, callTool, newThread, prompt } from "./support.ts";

const INIT = `
import { writeFileSync } from "node:fs";

export default (ctx) => {
  ctx.agents.reader({
    name: "memo",
    description: "Memo files; <file>:<word> one word.",
    extensions: [".memo", ".MEMO.gz"],
    read: (path, call) =>
      ["path " + path, "selector " + (call.selector ?? "-"), "thread " + call.threadId, "line 4"].join("\\n"),
  });
  // Loses .memo to "memo" (first by name), keeps .gz but not .memo.gz (the longest extension wins).
  ctx.agents.reader({ name: "zz", description: "Other.", extensions: [".memo", ".gz"], read: () => "zz" });
  ctx.agents.reader({
    name: "pages",
    description: "Pages itself.",
    extensions: [".pages"],
    read: (_path, { offset, limit }) => ({ text: "offset " + offset + "\\nlimit " + limit + "\\n3\\n4", paged: true }),
  });
  ctx.agents.reader({
    name: "broken",
    description: "Fails.",
    extensions: [".broken"],
    read: () => { throw new Error("not a broken file"); },
  });
  ctx.agents.reader({
    name: "slow",
    description: "Hangs until cancelled.",
    extensions: [".slow"],
    read: (_path, { signal }) => {
      writeFileSync(${JSON.stringify("MARK")} + "-started", "reading");
      const { promise, reject } = Promise.withResolvers();
      signal.addEventListener("abort", () => {
        writeFileSync(${JSON.stringify("MARK")}, "aborted");
        reject(new Error("stopped"));
      });
      return promise;
    },
  });
  const refused = [];
  for (const definition of [
    { name: "Bad", description: "", extensions: [".a"], read: () => "" },
    { name: "none", description: "", extensions: [], read: () => "" },
    { name: "dotless", description: "", extensions: ["zip"], read: () => "" },
    { name: "noread", description: "", extensions: [".a"] },
  ]) {
    try {
      ctx.agents.reader(definition);
    } catch (error) {
      refused.push(error.message);
    }
  }
  ctx.agents.uri("refused", { description: "The refused declarations.", read: () => refused.join("\\n") });
};
`;

let a: Agents;
let mark: string;

beforeAll(async () => {
  const marks = mkdtempSync(join(tmpdir(), "omfp-declared-readers-"));
  mark = join(marks, "aborted");
  a = await agents({
    ".omfp/init.ts": INIT.replaceAll('"MARK"', JSON.stringify(mark)),
    "notes.memo": "raw memo",
    "sub/data.Memo.GZ": "zipped",
    "a.pages": "",
    "b.broken": "",
    "c.slow": "",
    "plain.txt": "plain text",
    "only.gz": "",
  });
}, 30_000);

afterAll(async () => {
  await a.cleanup();
  rmSync(join(mark, ".."), { recursive: true, force: true });
});

// spec: DMN-1242
test("read runs the reader on the file for the reading thread and pages its text by lines", async () => {
  const thread = await newThread(a);
  const file = join(a.folder, "notes.memo");
  expect(await callTool(a, thread, "read", { path: "notes.memo" })).toEqual({
    name: "read",
    isError: false,
    text: `path ${file}\nselector -\nthread ${thread}\nline 4`,
  });
  expect(await callTool(a, thread, "read", { path: file, offset: 2, limit: 2 })).toMatchObject({
    isError: false,
    text: `selector -\nthread ${thread}\n\n[lines 2-3 of 4; read on with offset 4]`,
  });
});

// spec: DMN-1242
test("<file>:<selector> hands the reader what follows the file's first colon; extensions match in any case", async () => {
  const thread = await newThread(a);
  const read = async (path: string) =>
    (await callTool(a, thread, "read", { path })).text.split("\n").slice(0, 2).join("\n");
  expect(await read("notes.memo:users:active")).toBe(`path ${join(a.folder, "notes.memo")}\nselector users:active`);
  expect(await read("./sub/data.Memo.GZ:x")).toBe(`path ${join(a.folder, "sub", "data.Memo.GZ")}\nselector x`);
  expect(await read("notes.memo:")).toBe(`path ${join(a.folder, "notes.memo")}\nselector -`);
});

// spec: DMN-1241
test("an extension two readers declare is the first's by name, and the longest extension wins", async () => {
  const thread = await newThread(a);
  expect((await callTool(a, thread, "read", { path: "only.gz" })).text).toBe("zz");
  expect((await callTool(a, thread, "read", { path: "sub/data.Memo.GZ" })).text).toStartWith("path ");
});

// spec: DMN-1242
test("a reader that pages itself gets offset and limit and its text is shown as it is", async () => {
  const thread = await newThread(a);
  expect(await callTool(a, thread, "read", { path: "a.pages", offset: 3, limit: 1 })).toMatchObject({
    isError: false,
    text: "offset 3\nlimit 1\n3\n4",
  });
});

// spec: DMN-1242
test("a reader that throws fails the call with its message", async () => {
  const thread = await newThread(a);
  const failed = await callTool(a, thread, "read", { path: "b.broken" });
  expect(failed.isError).toBe(true);
  expect(failed.text).toContain("not a broken file");
});

// spec: DMN-1243
test("raw reads, other extensions and missing files read as pi does", async () => {
  const thread = await newThread(a);
  expect(await callTool(a, thread, "read", { path: "notes.memo", raw: true })).toMatchObject({
    isError: false,
    text: "raw memo",
  });
  expect(await callTool(a, thread, "read", { path: "plain.txt" })).toMatchObject({
    isError: false,
    text: "plain text",
  });
  const missing = await callTool(a, thread, "read", { path: "missing.memo:x" });
  expect(missing.isError).toBe(true);
  expect(missing.text).toContain("missing.memo:x");
});

// spec: DMN-1242
test("local:// files go to their reader too", async () => {
  const thread = await newThread(a);
  await callTool(a, thread, "write", { path: "local://kept.memo", content: "kept" });
  const { text } = await callTool(a, thread, "read", { path: "local://kept.memo:w" });
  expect(text).toMatch(/^path \/.+\/local\/kept\.memo\nselector w\n/);
});

// spec: DMN-1241
test("malformed declarations fail naming what is wrong", async () => {
  const thread = await newThread(a);
  const { text } = await callTool(a, thread, "read", { path: "refused://" });
  expect(text.split("\n")).toEqual([
    "agents.reader(Bad): the name is 1-64 lowercase letters, digits, _ and -",
    'agents.reader(none): extensions are one or more name endings with their dot, like ".zip" or ".tar.gz"',
    'agents.reader(dotless): extensions are one or more name endings with their dot, like ".zip" or ".tar.gz", not "zip"',
    "agents.reader(noread): expected { name, description: string, extensions: string[], read(path, call) }",
  ]);
});

// spec: DMN-1241
test("read's description names the readers with their extensions", async () => {
  const thread = await newThread(a);
  const system = await answer(a, thread, "system: ", await prompt(a, thread, "system prompt"));
  expect(system).toContain("- `.memo`, `.memo.gz`: Memo files; <file>:<word> one word.");
  expect(system).toContain("- `.gz`: Other.");
  expect(system).toContain("`raw: true` reads the file itself");
});

// spec: DMN-1244
test("aborting the turn aborts the running read's signal in the workspace host", async () => {
  const thread = await newThread(a);
  await prompt(a, thread, JSON.stringify({ calls: [{ name: "read", args: { path: "c.slow" } }] }));
  /** Resolves once `file` exists: the reader runs in the workspace host's worker, its files the only sign. */
  const written = (file: string, what: string) =>
    within(
      what,
      (async () => {
        while (!existsSync(file)) await Bun.sleep(20);
      })(),
    );
  await written(`${mark}-started`, "the read to start in the workspace host");
  await a.client.call("thread.abort", { threadId: thread });
  await written(mark, "the read to see its abort");
  await until(a.client, "the turn to settle", (model) => model.thread(thread)?.state.settled === true);
});
