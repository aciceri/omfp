/**
 * Declared web search providers (DMN-1460) through the real workspace host: registry, ordered fallback, and aborts.
 */

import { afterEach, expect, test } from "bun:test";
import { WorkspaceMethods } from "../../src/contracts.ts";
import { DeclaredSearchMethods } from "../../src/features/declared-search.ts";
import type { CallContext } from "../../src/kernel/context.ts";
import type { ThreadHostContext } from "../../src/pi/feature.ts";
import { searchDeclared } from "../../src/pi/features/declared-search.ts";
import { within } from "../kernel/support.ts";
import { cleanup, client, started, workspaceIds } from "../threads/support.ts";
import { rejection, useWorkspaces, type Workspace } from "./harness.ts";

const workspace = useWorkspaces();
afterEach(cleanup);

function search(ws: Workspace, runId: string, query = "example", toolCallId = "call-1") {
  return ws.host?.call(WorkspaceMethods.searchRun, { runId, query, threadId: "t-1", toolCallId }) ?? Promise.reject();
}

function cancel(ws: Workspace, runId: string) {
  return ws.host?.call(WorkspaceMethods.searchCancel, { runId }) ?? Promise.reject();
}

// spec: DMN-1460
test("search tries live providers in declaration order, omits private errors and returns the first valid answer", async () => {
  const ws = workspace();
  ws.write(
    ws.initFile,
    `
    export default (ctx) => {
      ctx.agents.searchProvider("z-first", { description: "First engine", search() {
        return Promise.reject(new Error("private credentials"));
      } });
      ctx.agents.searchProvider("x-next", { search: () => ({ answer: "not enough", sources: ["wrong"] }) });
      ctx.agents.searchProvider("y-good", { search: (query, { threadId, toolCallId }) =>
        ({
          answer: query + " " + threadId + "/" + toolCallId,
          sources: [{ title: "Example", url: "https://example.com" }],
          model: "ignored", citations: [], searchQueries: ["ignored"],
        })
      });
      ctx.agents.searchProvider("a-last", { search: () => { throw new Error("never reached"); } });
    };
  `,
  );
  expect((await ws.start()).errors).toEqual([]);
  const registry = await ws.registry.when((value) => value.searchProviders.length === 4);
  expect(registry.searchProviders).toEqual([
    { name: "z-first", description: "First engine", origin: ws.initFile },
    { name: "x-next", origin: ws.initFile },
    { name: "y-good", origin: ws.initFile },
    { name: "a-last", origin: ws.initFile },
  ]);
  expect(await search(ws, "r1")).toEqual({
    provider: "y-good",
    result: { answer: "example t-1/call-1", sources: [{ title: "Example", url: "https://example.com" }] },
    notes: ["z-first: search failed", "x-next: invalid search result"],
  });
  for (const [declaration, message] of [
    ['"not valid", { search() {} }', "the name must be"],
    ['"valid", { search: 3 }', "search is not a function"],
    ['"valid", { description: 3, search() {} }', "description is not a string"],
  ] as const) {
    expect((await rejection(ws.eval(`ctx.agents.searchProvider(${declaration});`))).message).toContain(message);
  }
});

// spec: DMN-1460
test("cancelling search aborts the provider, does not fall through, and may precede the run", async () => {
  const ws = workspace();
  ws.write(
    ws.initFile,
    `
    export default (ctx) => {
      ctx.agents.searchProvider("waiting", { search: (_query, { signal }) => new Promise(() => {
        signal.addEventListener("abort", () => { globalThis.cancelled = true; });
        ctx.call("started", null);
      }) });
      ctx.agents.searchProvider("fallback", { search() {
        globalThis.fellThrough = true;
        return { sources: [] };
      } });
      ctx.methods.define("state", () => [globalThis.cancelled ?? false, globalThis.fellThrough ?? false]);
    };
  `,
  );
  expect((await ws.start()).errors).toEqual([]);
  const running = rejection(search(ws, "r1"));
  const started = await ws.kernelCalls.next();
  expect(started.method).toBe("started");
  started.answer(null);
  expect(await cancel(ws, "r1")).toBeNull();
  expect((await running).code).toBe("aborted");
  expect(await ws.call("state")).toEqual([true, false]);

  expect(await cancel(ws, "r2")).toBeNull();
  expect((await rejection(search(ws, "r2"))).code).toBe("aborted");
  expect(ws.kernelCalls.pending).toBe(0);
});

// spec: DMN-1460
test("disposing a provider aborts its search, falls through, and removes the declaration", async () => {
  const ws = workspace();
  expect((await ws.start()).errors).toEqual([]);
  await ws.eval(
    `
    ctx.agents.searchProvider("waiting", { search: (_query, { signal }) => new Promise(() => {
      signal.addEventListener("abort", () => { globalThis.cancelled = true; });
      void ctx.call("started", null).catch(() => {});
    }) });
  `,
    "waiting",
  );
  await ws.eval(
    `
    ctx.agents.searchProvider("fallback", { search: () => ({ answer: String(globalThis.cancelled), sources: [] }) });
  `,
    "fallback",
  );
  const running = search(ws, "r1");
  (await ws.kernelCalls.next()).answer(null);
  await ws.eval("return 1;", "waiting");
  expect(await running).toEqual({
    provider: "fallback",
    result: { answer: "true", sources: [] },
    notes: ["waiting: search cancelled"],
  });
  const registry = await ws.registry.when((value) => value.searchProviders.length === 1);
  expect(registry.searchProviders.map(({ name }) => name)).toEqual(["fallback"]);
  expect(await search(ws, "r2")).toMatchObject({ provider: "fallback", notes: [] });
});

// spec: DMN-1460, AGT-500
test("the kernel runs workspace search only for threads with web_search and cancels it when the host stops", async () => {
  const runningSearch = Promise.withResolvers<void>();
  const abortedSearch = Promise.withResolvers<void>();
  const { test: daemon, kernel } = await started({
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    features: [
      {
        install(k) {
          k.methods.define("test.search_started", () => {
            runningSearch.resolve();
          });
          k.methods.define("test.search_aborted", () => {
            abortedSearch.resolve();
          });
        },
      },
    ],
  });
  const user = client(daemon);
  const [workspaceId = ""] = await workspaceIds(user);
  const ws = kernel.workspaces.require(workspaceId);
  await ws.eval({
    code: `
    ctx.agents.searchProvider("test", { search(query, { signal }) {
      if (query === "answer") return { answer: query, sources: [] };
      return new Promise(() => {
        signal.addEventListener("abort", () => { void ctx.call("test.search_aborted", null); });
        void ctx.call("test.search_started", null);
      });
    } });
  `,
  });
  const denied = await user.call("threads.create", { workspace: { id: workspaceId }, tools: ["read"] });
  const allowed = await user.call("threads.create", { workspace: { id: workspaceId }, tools: ["web_search"] });
  function runFor(threadId: string, query: string, principal: CallContext["principal"] = { kind: "agent", threadId }) {
    return kernel.methods.call(
      DeclaredSearchMethods.run,
      { query, toolCallId: "test-1" },
      {
        client: "test",
        connection: null,
        principal,
      },
    );
  }
  expect((await rejection(runFor(denied.id, "answer"))).code).toBe("unauthorized");
  expect((await rejection(runFor(allowed.id, "answer", { kind: "user" }))).code).toBe("unauthorized");
  expect(await runFor(allowed.id, "answer")).toEqual({
    provider: "test",
    result: { answer: "answer", sources: [] },
    notes: [],
  });
  await user.call("thread.prompt", { threadId: allowed.id, text: "hello" });
  const run = rejection(runFor(allowed.id, "wait"));
  await within("provider start", runningSearch.promise);
  await user.call("thread.stop", { threadId: allowed.id });
  expect((await run).code).toBe("aborted");
  await within("provider abort", abortedSearch.promise);
});

// spec: DMN-1460
test("thread-side search aborts immediately and tells the kernel to cancel the run", async () => {
  const calls: unknown[] = [];
  const { promise: reply, resolve } = Promise.withResolvers<unknown>();
  const host = {
    callKernel(method: string, params: unknown): Promise<unknown> {
      calls.push({ method, params });
      return method === DeclaredSearchMethods.run ? reply : Promise.resolve(null);
    },
  } as ThreadHostContext;
  const controller = new AbortController();
  const running = rejection(searchDeclared(host, "call-id", "query", controller.signal));
  controller.abort();
  expect((await running).code).toBe("aborted");
  expect((await rejection(searchDeclared(host, "later", "query", controller.signal))).code).toBe("aborted");
  resolve({ notes: [] });
  expect(calls).toEqual([
    { method: DeclaredSearchMethods.run, params: { toolCallId: "call-id", query: "query" } },
    { method: DeclaredSearchMethods.cancel, params: { toolCallId: "call-id" } },
  ]);
});
