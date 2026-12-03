// The thread host's `read` with the workspace's file readers and URI schemes, in this process: the `uris` feature on a
// fake pi and a fake kernel. Which kernel method a path goes to with which params, how the answer is paged, `raw`, and
// the cancel of an aborted call. `test/agents/declared-readers.test.ts` runs the same through the whole daemon.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult, ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentContext } from "../../src/features/agents/contract.ts";
import { DeclaredToolMethods } from "../../src/features/declared-tools.ts";
import type { ThreadHostContext } from "../../src/pi/feature.ts";
import { conventions } from "../../src/pi/features/conventions.ts";
import { uris } from "../../src/pi/features/uris.ts";
import { RpcFailure } from "../../src/rpc.ts";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "omfp-read-routing-"));
  mkdirSync(join(dir, "local"));
  writeFileSync(join(dir, "notes.memo"), "raw memo");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A kernel call the fake kernel got. */
type Called = [method: string, params: unknown];

/** The `read` tool of a session whose workspace declares the `memo` reader and `memo://`, after `session_start`. */
async function session(answer: (method: string, params: unknown) => unknown) {
  const called: Called[] = [];
  const host = {
    init: { cwd: dir, localDir: join(dir, "local") },
    endpoint: {},
    emit: () => {},
    callKernel: async (method: string, params: unknown) => {
      called.push([method, params]);
      if (method === DeclaredToolMethods.declared) {
        return {
          tools: [],
          uris: [{ scheme: "memo", description: "Memos." }],
          readers: [{ name: "memo", description: "Memo files.", extensions: [".memo"] }],
        };
      }
      return answer(method, params);
    },
  } as unknown as ThreadHostContext;
  const tools = new Map<string, ToolDefinition>();
  const started: (() => Promise<void>)[] = [];
  const pi = {
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    on: (event: string, handler: () => Promise<void>) => {
      if (event === "session_start") started.push(handler);
    },
  } as unknown as ExtensionAPI;
  uris.extension?.(pi, host);
  for (const handler of started) await handler();
  const read = tools.get("read");
  if (read === undefined) throw new Error("no read");
  const run = async (params: Record<string, unknown>, signal?: AbortSignal) => {
    const result: AgentToolResult<unknown> = await read.execute(
      "call-1",
      params,
      signal,
      undefined,
      undefined as never,
    );
    return result.content.map((block) => ("text" in block ? block.text : "")).join("");
  };
  return { read, run, called: () => called.filter(([method]) => method !== DeclaredToolMethods.declared) };
}

// spec: DMN-1242
test("a reader's file goes to agents.read_file with its selector and page; the core pages unless the reader did", async () => {
  let paged = false;
  const { run, called } = await session(() => ({ text: "1\n2\n3", contentType: "text/plain", paged }));
  expect(await run({ path: "notes.memo:a:b", offset: 2, limit: 1 })).toBe(
    "2\n\n[lines 2-2 of 3; read on with offset 3]",
  );
  expect(called()).toEqual([
    [
      "agents.read_file",
      { reader: "memo", path: join(dir, "notes.memo"), selector: "a:b", offset: 2, limit: 1, toolCallId: "call-1" },
    ],
  ]);
  paged = true;
  expect(await run({ path: "notes.memo", limit: 1 })).toBe("1\n2\n3");
});

// spec: DMN-1243
test("raw: true reads the file as pi does, and read's parameters and description name raw and the readers", async () => {
  const { read, run, called } = await session(() => ({ text: "", contentType: "text/plain", paged: false }));
  expect(await run({ path: "notes.memo", raw: true })).toBe("raw memo");
  expect(called()).toEqual([]);
  const schema: unknown = read.parameters;
  expect(schema).toMatchObject({ properties: { raw: { type: "boolean" } } });
  expect(read.description).toContain("- `.memo`: Memo files.");
  expect(read.description).toContain("- `memo://`: Memos.");
});

// spec: DMN-1216
test("a declared scheme's URI goes to agents.read and is paged by lines", async () => {
  const { run, called } = await session(() => ({ text: "a\nb", contentType: "text/markdown" }));
  expect(await run({ path: "memo://x", limit: 1 })).toBe("a\n\n[lines 1-1 of 2; read on with offset 2]");
  expect(called()).toEqual([["agents.read", { uri: "memo://x", toolCallId: "call-1" }]]);
  expect(await run({ path: "memo://x", offset: 2 })).toBe("b");
});

// spec: DMN-1244
test("an aborted call cancels the read in the kernel; a failed read fails the call with its message", async () => {
  const pending = Promise.withResolvers<unknown>();
  const { run, called } = await session((method) =>
    method === "agents.read_file" ? pending.promise : Promise.resolve({}),
  );
  const controller = new AbortController();
  const reading = run({ path: "notes.memo" }, controller.signal);
  controller.abort();
  pending.reject(new RpcFailure("aborted", "reading notes.memo was cancelled"));
  await expect(reading).rejects.toThrow("reading notes.memo was cancelled");
  expect(called()).toContainEqual(["agents.read_cancel", { toolCallId: "call-1" }]);
});

// spec: AGT-340
test("the conventions name the file readers among what init files declare", () => {
  const context: AgentContext = {
    threadId: "t1",
    workspace: { id: "w1", name: "work", path: dir },
    agentsDirs: [],
    agentsFiles: [],
  };
  expect(conventions(context)).toContain("(`ctx.agents.context`, `.tool`, `.uri`, `.reader`)");
});
