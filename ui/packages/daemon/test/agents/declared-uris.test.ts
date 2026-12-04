// URI schemes of init files (`ctx.agents.uri`) through the whole daemon with its real hosts (pi sessions on the scripted
// model of `faux-tools.ts`): `read` of a declared scheme's URI runs its code in the workspace host and pages the text;
// the bare `<scheme>://` is its listing; a failing read fails the call; the other file tools refuse the URIs; omfp's own
// schemes cannot be declared; `read`'s description names the schemes; aborting the turn aborts the running read.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until, within } from "../kernel/support.ts";
import { type Agents, agents, answer, callTool, newThread, prompt } from "./support.ts";

const INIT = `
import { writeFileSync } from "node:fs";

export default (ctx) => {
  ctx.agents.uri("memo", {
    description: "Memos by name.",
    read: (uri, call) =>
      uri === "memo://json"
        ? { text: '{"a":1}', contentType: "application/json" }
        : ["memo " + uri.slice("memo://".length), "thread " + call.threadId, "line 3", "line 4"].join("\\n"),
    list: () => "every memo",
  });
  ctx.agents.uri("broken", { description: "Fails.", read: () => { throw new Error("no such memo"); } });
  ctx.agents.uri("slow", {
    description: "Hangs until cancelled.",
    read: (_uri, { threadId, signal }) => {
      writeFileSync(${JSON.stringify("MARK")} + "-started-" + threadId, "reading");
      const { promise, reject } = Promise.withResolvers();
      signal.addEventListener("abort", () => {
        writeFileSync(${JSON.stringify("MARK")} + "-" + threadId, "aborted");
        reject(new Error("stopped"));
      });
      return promise;
    },
  });
  const refused = [];
  for (const scheme of ["omfp", "file", "local", "HTTP", "x://"]) {
    try {
      ctx.agents.uri(scheme, { description: "", read: () => "" });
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
  const marks = mkdtempSync(join(tmpdir(), "omfp-declared-uris-"));
  mark = join(marks, "aborted");
  a = await agents({ ".omfp/init.ts": INIT.replaceAll('"MARK"', JSON.stringify(mark)) });
}, 30_000);

afterAll(async () => {
  await a.cleanup();
  rmSync(join(mark, ".."), { recursive: true, force: true });
});

// spec: DMN-1216
test("read runs the scheme's code for the reading thread and pages its text by lines", async () => {
  const thread = await newThread(a);
  expect(await callTool(a, thread, "read", { path: "memo://groceries" })).toEqual({
    name: "read",
    isError: false,
    text: `memo groceries\nthread ${thread}\nline 3\nline 4`,
  });
  expect(await callTool(a, thread, "read", { path: "memo://groceries", offset: 2, limit: 2 })).toMatchObject({
    isError: false,
    text: `thread ${thread}\nline 3\n\n[lines 2-3 of 4; read on with offset 4]`,
  });
  expect(await callTool(a, thread, "read", { path: "memo://json" })).toMatchObject({ isError: false, text: '{"a":1}' });
});

// spec: DMN-1216
test("the bare scheme is its listing; a read that throws fails the call with its message", async () => {
  const thread = await newThread(a);
  expect(await callTool(a, thread, "read", { path: "memo://" })).toMatchObject({ isError: false, text: "every memo" });
  const failed = await callTool(a, thread, "read", { path: "broken://x" });
  expect(failed.isError).toBe(true);
  expect(failed.text).toContain("no such memo");
});

// spec: DMN-1216
test("the other file tools refuse a declared scheme's URIs as read-only", async () => {
  const thread = await newThread(a);
  const written = await callTool(a, thread, "write", { path: "memo://groceries", content: "eggs" });
  expect(written).toMatchObject({ isError: true, text: "memo://groceries is read-only: read it with read" });
});

// spec: DMN-1215
test("omfp's own schemes, file and malformed schemes cannot be declared", async () => {
  const thread = await newThread(a);
  const { text } = await callTool(a, thread, "read", { path: "refused://" });
  expect(text.split("\n")).toEqual([
    "agents.uri(omfp): omfp:// is omfp's own",
    "agents.uri(file): file:// is omfp's own",
    "agents.uri(local): local:// is omfp's own",
    "agents.uri(HTTP): the scheme is lowercase letters, digits, +, - and ., no ://",
    "agents.uri(x://): the scheme is lowercase letters, digits, +, - and ., no ://",
  ]);
});

// spec: DMN-1215
test("read's description names the workspace's schemes with theirs", async () => {
  const thread = await newThread(a);
  const system = await answer(a, thread, "system: ", await prompt(a, thread, "system prompt"));
  expect(system).toContain("`memo://`: Memos by name.");
  expect(system).toContain("`slow://`: Hangs until cancelled.");
});

/** Resolves once `file` exists: the scheme's code runs in the workspace host's worker, its files the only sign. */
function written(file: string, what: string): Promise<void> {
  return within(
    what,
    (async () => {
      while (!existsSync(file)) await Bun.sleep(20);
    })(),
  );
}

/** Starts a `slow://` read in a new thread; resolves once it runs in the workspace host. */
async function slowRead(): Promise<string> {
  const thread = await newThread(a);
  await prompt(a, thread, JSON.stringify({ calls: [{ name: "read", args: { path: "slow://x" } }] }));
  await written(`${mark}-started-${thread}`, "the read to start in the workspace host");
  return thread;
}

// spec: DMN-1217
test("aborting the turn aborts the running read's signal in the workspace host", async () => {
  const thread = await slowRead();
  await a.client.call("thread.abort", { threadId: thread });
  await written(`${mark}-${thread}`, "the read to see its abort");
  await until(a.client, "the turn to settle", (model) => model.thread(thread)?.state.settled === true);
});

// spec: DMN-1217
test("stopping or deleting the thread aborts its running read's signal in the workspace host", async () => {
  for (const method of ["thread.stop", "threads.delete"] as const) {
    const thread = await slowRead();
    await a.client.call(method, { threadId: thread });
    await written(`${mark}-${thread}`, `the read to see its abort after ${method}`);
  }
});
