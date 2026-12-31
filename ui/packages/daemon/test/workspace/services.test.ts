// The services of a host's root context in this process (`workspace/services.ts`, as `hosts/workspace.ts` and
// `hosts/user.ts` provide them): what each declaring service puts in the registry and checks, `ctx.call`,
// `ctx.threads`, `ctx.auth` and `ctx.dataDir` against a fake kernel, the lifecycle events, and the runs of declared
// tools and URI schemes. `host.test.ts`, `call.test.ts`, `tools.test.ts` and `declarations.test.ts` drive the same
// code through a real supervised host.

import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isObject, type ThreadEvent } from "@omfp/core";
import { Context, type Fiber } from "cordis";
import { KernelMethodsForHosts, type Registry, type ToolResult } from "../../src/contracts.ts";
import { RpcFailure } from "../../src/rpc.ts";
import { describeError } from "../../src/workspace/errors.ts";
import { Declarations, Origins } from "../../src/workspace/registry.ts";
import { decideTool } from "../../src/workspace/runs.ts";
import { DISPOSED, emitAgentCall, emitLifecycle, emitStopping, provideServices } from "../../src/workspace/services.ts";
import { readOnlyCall, ToolRuns } from "../../src/workspace/tools.ts";
import { DeclaredReads, MAX_URI_TEXT } from "../../src/workspace/uris.ts";

const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

type Kernel = (method: string, params: unknown) => Promise<unknown>;

/**
 * A host's root context with every service, in a temporary workspace folder: `user` makes it the user host (`ctx.auth`,
 * no `ctx.omfp`). `kernel` answers its calls; `load` applies an init file's plugin, marked with its origin.
 */
async function host({ user = false, kernel = (() => Promise.resolve(null)) as Kernel } = {}) {
  const path = mkdtempSync(join(tmpdir(), "omfp-services-"));
  folders.push(path);
  const userInit = join(path, "config", "init.ts");
  const sent: Registry[] = [];
  const declarations = new Declarations((registry) => sent.push(registry));
  const origins = new Origins(path);
  const root = new Context();
  const calls: [string, unknown][] = [];
  const threads = provideServices(
    root,
    { declarations, origins },
    {
      ...(user ? {} : { workspace: { workspaceId: "w1", path } }),
      kernel: (method, params) => {
        calls.push([method, params]);
        return kernel(method, params);
      },
      auth: user && { agentDir: join(path, "pi-agent") },
      daemonWide: (origin) => origin === userInit,
      pluginsDir: join(path, "plugins"),
    },
  );
  const load = async (file: string, apply: (ctx: Context) => unknown): Promise<Fiber> => {
    const fiber = root.use({
      name: file,
      apply: (ctx: Context) => {
        origins.mark(ctx, { label: file, dir: dirname(file) });
        apply(ctx);
      },
    });
    await fiber;
    return fiber;
  };
  /** The registry once the changes of this microtask were published. */
  const registry = async () => {
    await Bun.sleep(0);
    return declarations.registry();
  };
  return { path, userInit, root, declarations, threads, calls, sent, load, registry };
}

// spec: DMN-1203
test("each service declares for its init file, paths from the file's folder; the latest declaration wins", async () => {
  const { path, load, registry, sent } = await host();
  const file = join(path, ".omfp", "init.ts");
  const dir = dirname(file);
  const first = await load(file, (ctx) => {
    ctx.methods.define("hello", () => "hi");
    ctx.views.define("review", { title: "Review", layout: "omfp:chat" });
    ctx.widgets.define("changes", "./changes.tsx");
    ctx.keys.bind("spc g r", "view.switch", "review");
    ctx.keys.bindIn("insert", "C-s", "send");
    ctx.jobs.define("nightly", { schedule: "0 2 * * *", prompt: { text: "Summarize." } });
    ctx.jobs.define("build", { command: "make", cwd: "src", description: "Builds", missed: "run" });
    ctx.window.load("./menu.ts");
    ctx.agents.context({ agentsFiles: ["./AGENTS.md"], prompt: "Be brief." });
    ctx.shell.slot("left", "./left.tsx");
    ctx.shell.slot("main", "omfp:chat");
    ctx.mcp.define("docs", { command: "docs-mcp", cwd: "./mcp" });
    ctx.mcp.define("remote", { url: "https://example.com/mcp" });
    ctx.settings({ agents: { maxDepth: 3 } });
  });
  const declared = await registry();
  expect(declared).toMatchObject({
    methods: [{ name: "hello", origin: file }],
    views: [{ id: "review", title: "Review", layout: "omfp:chat", origin: file }],
    widgets: [{ name: "changes", path: join(dir, "changes.tsx"), origin: file }],
    keys: [
      { mode: "insert", keys: "C-s", command: "send", origin: file },
      { mode: "normal", keys: "spc g r", command: "view.switch", args: ["review"], origin: file },
    ],
    jobs: [
      {
        name: "build",
        run: false,
        job: { command: "make", cwd: "src", description: "Builds", missed: "run", trigger: "manual" },
      },
      { name: "nightly", job: { trigger: "schedule", prompt: { text: "Summarize.", thread: "new" } } },
    ],
    windowModules: [{ path: join(dir, "menu.ts"), origin: file }],
    agents: { agentsFiles: [join(dir, "AGENTS.md")], prompt: "Be brief.", origin: file },
    slots: [
      { name: "left", ref: join(dir, "left.tsx") },
      { name: "main", ref: "omfp:chat" },
    ],
    mcp: [
      { name: "docs", config: { command: "docs-mcp", cwd: join(dir, "mcp") } },
      { name: "remote", config: { url: "https://example.com/mcp" } },
    ],
    settings: [{ declared: { agents: { maxDepth: 3 } }, origin: file }],
    errors: [],
  });
  // One load is one notice.
  expect(sent).toHaveLength(1);

  // A later file's declaration of the same key wins until it goes.
  const later = join(path, "later.ts");
  const second = await load(later, (ctx) => {
    ctx.methods.define("hello", () => "later");
    ctx.agents.context({ agentsFiles: "self" });
  });
  expect((await registry()).methods).toEqual([{ name: "hello", origin: later }]);
  expect((await registry()).agents).toEqual({ agentsFiles: "self", origin: later });
  await second.dispose();
  expect((await registry()).methods).toEqual([{ name: "hello", origin: file }]);

  await first.dispose();
  const empty = await registry();
  expect([empty.methods, empty.views, empty.jobs, empty.settings, empty.mcp]).toEqual([[], [], [], [], []]);
  expect(empty.agents).toBeNull();
});

// spec: AGT-511
test("named context prompts compose by name before the effective unnamed context", async () => {
  const { path, load, registry } = await host();
  const user = join(path, "user.ts");
  const workspace = join(path, "workspace.ts");
  const first = await load(user, (ctx) => {
    ctx.agents.context({ prompt: "user", agentsFiles: "self" });
    ctx.agents.context({ prompt: "first" }, "one");
    ctx.agents.context({ prompt: "second" }, "two");
  });
  const second = await load(workspace, (ctx) => {
    ctx.agents.context({ prompt: "replacement" }, "one");
    ctx.agents.context({ prompt: " workspace ", agentsFiles: ["./AGENTS.md"] });
  });
  expect((await registry()).agents).toEqual({
    agentsFiles: [join(path, "AGENTS.md")],
    origin: workspace,
    prompt: "replacement\n\nsecond\n\nworkspace",
  });
  await second.dispose();
  expect((await registry()).agents).toEqual({ agentsFiles: "self", origin: user, prompt: "first\n\nsecond\n\nuser" });
  await first.dispose();
  expect((await registry()).agents).toBeNull();
});

// spec: AGT-511
test("an init declaration replacing a live eval prompt keeps its place", async () => {
  const { path, load, registry } = await host();
  await load("eval:reporting", (ctx) => {
    ctx.agents.context({ prompt: "first" }, "one");
    ctx.agents.context({ prompt: "second" }, "two");
  });
  await load(join(path, "init.ts"), (ctx) => {
    ctx.agents.context({ prompt: "replacement" }, "two");
  });
  expect((await registry()).agents?.prompt).toBe("first\n\nreplacement");
});

// spec: AGT-511
test("a named context takes a non-empty name and a prompt, never agentsFiles", async () => {
  const { path, load, registry } = await host();
  await load(join(path, "init.ts"), (ctx) => {
    for (const name of ["", "  ", 42, null]) {
      expect(() => ctx.agents.context({ prompt: "text" }, name as never)).toThrow(/agents\.context:.*name/);
    }
    expect(() => ctx.agents.context({} as never, "addon")).toThrow(/agents\.context:.*prompt/);
    expect(() => ctx.agents.context({ prompt: "text", agentsFiles: "self" } as never, "addon")).toThrow(
      /agents\.context:.*agentsFiles/,
    );
  });
  expect((await registry()).agents).toBeNull();
});

// spec: DMN-1203, DMN-1403
test("what a declaring service cannot take throws naming the call", async () => {
  const { path, load } = await host();
  const failures: string[] = [];
  await load(join(path, "init.ts"), (ctx) => {
    const attempts: (() => unknown)[] = [
      () => ctx.methods.define("m", "nope" as never),
      () => ctx.views.define("v", { title: 1 } as never),
      () => ctx.views.define("v", { title: "V", layout: "x", render: () => {} } as never),
      () => ctx.keys.bind("a", 1 as never),
      () => ctx.jobs.define("j", {}),
      () => ctx.jobs.define("j", { command: "a", run: () => {} }),
      () => ctx.jobs.define("j", { run: "make" as never }),
      () => ctx.jobs.define("j", { command: "a", trigger: "schedule" }),
      () => ctx.jobs.define("j", { prompt: { text: "t", thread: "reuse", ephemeral: true } }),
      () => ctx.agents.context({ agentsFiles: "top-level" as never }),
      () => ctx.agents.context({ agentsFiles: "self", prompt: 1 as never }),
      () => ctx.mcp.define("x", { args: [] }),
    ];
    for (const attempt of attempts) {
      try {
        attempt();
        failures.push("no error");
      } catch (error) {
        failures.push(`${(error as Error).name}: ${(error as Error).message}`);
      }
    }
  });
  expect(failures).toEqual([
    "TypeError: methods.define(m): the handler is not a function",
    "TypeError: views.define(v): expected { title: string, layout }",
    expect.stringMatching(/^TypeError: views\.define\(v\): not plain data \(/),
    "TypeError: keys.bind(a): keys, command and args are strings",
    "TypeError: jobs.define(j): give exactly one of command, prompt and run",
    "TypeError: jobs.define(j): give exactly one of command, prompt and run",
    "TypeError: jobs.define(j): run is not a function",
    "TypeError: jobs.define(j): a schedule job needs a schedule",
    "TypeError: jobs.define(j): a reused thread cannot be ephemeral",
    'TypeError: agents.context: expected { agentsFiles?: "self" | string[], prompt?: string }',
    'TypeError: agents.context: expected { agentsFiles?: "self" | string[], prompt?: string }',
    "TypeError: mcp.define(x): expected { command: string, … } or { url: string, … }",
  ]);
});

// spec: DMN-1204
test("settings: a wrong one throws naming it, and ui, daemon and threads belong to the user's init file", async () => {
  const { path, userInit, load, registry } = await host();
  const errors: string[] = [];
  const attempt = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      errors.push((error as Error).message);
    }
  };
  await load(join(path, ".omfp", "init.ts"), (ctx) => {
    attempt(() => ctx.settings({ agents: { maxDepth: 0 } }));
    attempt(() => ctx.settings({ ui: { density: "compact" } } as never));
    attempt(() => ctx.settings({ threads: { autoResume: true } }));
  });
  await load(userInit, (ctx) => {
    ctx.settings({ threads: { autoResume: true } });
    ctx.settings({ agents: { codemode: false } });
  });
  expect(errors).toEqual([
    expect.stringMatching(/^settings: .*agents\.maxDepth/),
    "settings: `ui`, `daemon`, `threads` and `telemetry` apply to the whole daemon: declare them in the user's init.ts",
    "settings: `ui`, `daemon`, `threads` and `telemetry` apply to the whole daemon: declare them in the user's init.ts",
  ]);
  // Each declaration is its own: both stay, in declaration order.
  expect((await registry()).settings).toEqual([
    { declared: { threads: { autoResume: true } }, origin: userInit },
    { declared: { agents: { codemode: false } }, origin: userInit },
  ]);
});

// spec: DMN-1200
// spec: DMN-1202
test("ctx.call runs kernel.call; a disposed plugin's call, or one waiting when it is disposed, rejects disposed", async () => {
  const held = Promise.withResolvers<unknown>();
  const { path, load, calls } = await host({
    kernel: (method, params) =>
      (params as { method: string }).method === "slow" ? held.promise : Promise.resolve({ method, params }),
  });
  let plugin: Context | undefined;
  const fiber = await load(join(path, "init.ts"), (ctx) => {
    plugin = ctx;
  });
  if (plugin === undefined) throw new Error("not applied");
  const ctx = plugin;
  const answer: unknown = await ctx.call("threads.list" as never, { workspaceId: "w1" } as never);
  expect(answer).toEqual({
    method: KernelMethodsForHosts.call,
    params: { method: "threads.list", params: { workspaceId: "w1" } },
  });
  const waiting = ctx.call("slow" as never, {} as never);
  await fiber.dispose();
  await expect(waiting).rejects.toMatchObject({ code: DISPOSED });
  held.resolve("late");
  await expect(ctx.call("threads.list" as never, {} as never)).rejects.toMatchObject({
    code: DISPOSED,
    message: "ctx.call(threads.list): the calling plugin was disposed",
  });
  // The disposed call never reached the kernel.
  expect(calls.map(([, params]) => (params as { method: string }).method)).toEqual(["threads.list", "slow"]);
});

// spec: DMN-1226, DMN-1728
test("ctx.threads.follow hands its listener the thread's events until stop; signal sends plain data", async () => {
  const followed = { state: { settled: true }, summary: { id: "t1" } };
  const { path, load, threads, calls } = await host({
    kernel: (method, params) => {
      if (method === KernelMethodsForHosts.follow && (params as { threadId: string }).threadId === "gone") {
        return Promise.reject(new RpcFailure("not_found", "no thread gone"));
      }
      return Promise.resolve(method === KernelMethodsForHosts.follow ? followed : null);
    },
  });
  const events: ThreadEvent[] = [];
  let plugin: Context | undefined;
  await load(join(path, "init.ts"), (ctx) => {
    plugin = ctx;
  });
  if (plugin === undefined) throw new Error("not applied");
  const ctx = plugin;
  const handle = await ctx.threads.follow("t1", (event) => events.push(event));
  expect(handle).toMatchObject(followed);
  const [, followParams] = calls.at(-1) ?? [];
  const { followId } = followParams as { followId: string };
  expect(followParams).toEqual({ followId, threadId: "t1" });

  const event = { type: "agent_settled" } as unknown as ThreadEvent;
  threads.deliver({ followId, event });
  threads.deliver({ followId: "unknown", event });
  expect(events).toEqual([event]);

  const updates: string[] = [];
  const v2 = await ctx.threads.follow(
    "t1",
    (update) => updates.push(update.kind === "agent" ? update.event.type : update.kind),
    { version: 2 },
  );
  const params = calls.at(-1)?.[1];
  if (!isObject(params) || typeof params.followId !== "string") throw new Error("Missing the version 2 subscription");
  const v2Id = params.followId;
  threads.deliver({ followId: v2Id, event: { kind: "pi", event: { type: "agent_start" } } });
  threads.deliver({ followId: v2Id, event: { kind: "process", state: { state: "running" } } });
  await v2.stop();
  threads.deliver({ followId: v2Id, event: { kind: "pi", event: { type: "agent_start" } } });
  expect(updates).toEqual(["agent_start", "process"]);
  const beforeVersion = calls.length;
  await expect(Reflect.apply(ctx.threads.follow, ctx.threads, ["t1", () => {}, { version: 3 }])).rejects.toThrow(
    "version",
  );
  expect(calls).toHaveLength(beforeVersion);

  await ctx.threads.signal("t1", "progress", { done: 1 });
  await ctx.threads.signal("t1", "ping", undefined);
  expect(calls.slice(-2)).toEqual([
    [KernelMethodsForHosts.signal, { threadId: "t1", name: "progress", data: { done: 1 } }],
    [KernelMethodsForHosts.signal, { threadId: "t1", name: "ping", data: null }],
  ]);
  await expect(ctx.threads.signal("t1", "bad", { f: () => {} })).rejects.toThrow("threads.signal(bad): not plain data");

  await handle.stop();
  expect(calls.at(-1)).toEqual([KernelMethodsForHosts.unfollow, { followId }]);
  threads.deliver({ followId, event });
  expect(events).toHaveLength(1);

  // An unknown thread rejects, and its follow is forgotten without an unfollow.
  const before = calls.length;
  await expect(ctx.threads.follow("gone", () => {})).rejects.toMatchObject({ code: "not_found" });
  expect(calls.slice(before).map(([method]) => method)).toEqual([KernelMethodsForHosts.follow]);
  await expect(ctx.threads.follow("t1", "nope" as never)).rejects.toThrow("the listener is no function");

  // A listener that throws is logged; the next events still come.
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const thrown = await ctx.threads.follow("t1", () => {
      throw new Error("boom");
    });
    const [, params] = calls.at(-1) ?? [];
    threads.deliver({ followId: (params as { followId: string }).followId, event });
    expect(warn).toHaveBeenCalledWith("a threads.follow listener failed: Error: boom");
    await thrown.stop();
  } finally {
    warn.mockRestore();
  }
});

// spec: DMN-1225
test("ctx.auth.token is the user host's: a token, or undefined without a credential", async () => {
  const { path, load } = await host({
    user: true,
    kernel: (_method, params) =>
      Promise.resolve((params as { providerId: string }).providerId === "anthropic" ? "sk-token" : null),
  });
  let plugin: Context | undefined;
  await load(join(path, "init.ts"), (ctx) => {
    plugin = ctx;
  });
  if (plugin === undefined) throw new Error("not applied");
  expect(await plugin.auth.token("anthropic")).toBe("sk-token");
  expect(await plugin.auth.token("openai-codex")).toBeUndefined();
  await expect(plugin.auth.token("")).rejects.toThrow("auth.token: expected a provider id");
  expect(plugin.get("omfp")).toBeUndefined();

  const workspace = await host();
  let inWorkspace: Context | undefined;
  await workspace.load(join(workspace.path, "init.ts"), (ctx) => {
    inWorkspace = ctx;
  });
  expect(inWorkspace?.get("auth")).toBeUndefined();
  expect(inWorkspace?.omfp).toMatchObject({ workspaceId: "w1", path: workspace.path });
});

// spec: DMN-1223
test("ctx.dataDir is a named plugin's own folder; an init file's own code and a bad name have none", async () => {
  const { path, load } = await host();
  const seen: string[] = [];
  await load(join(path, "init.ts"), (ctx) => {
    try {
      seen.push(ctx.dataDir);
    } catch (error) {
      seen.push((error as Error).message);
    }
    ctx.plugin({
      name: "notes",
      apply: (child: Context) => {
        seen.push(child.dataDir);
      },
    });
    ctx.plugin({
      name: "../escape",
      apply: (child: Context) => {
        try {
          seen.push(child.dataDir);
        } catch (error) {
          seen.push((error as Error).message);
        }
      },
    });
  });
  expect(seen).toEqual([
    "ctx.dataDir belongs to a named plugin: load one with ctx.plugin({ name, apply })",
    join(path, "plugins", "notes"),
    'ctx.dataDir: plugin name "../escape" is no folder name (letters, digits, . _ -)',
  ]);
  expect(existsSync(join(path, "plugins", "notes"))).toBe(true);
});

test("tool/before hooks are asked in order; the first decision wins, a throw or a wrong answer is hook_failed", async () => {
  const { path, load, declarations, registry } = await host();
  const first = join(path, "user.ts");
  const second = join(path, "init.ts");
  const call = { threadId: "t1", tool: "bash", args: { command: "rm -rf /" } };
  expect(await decideTool(declarations, call)).toBe("allow");
  await load(first, (ctx) => {
    ctx.on("tool/before", ({ tool }) => (tool === "edit" ? "deny" : undefined));
  });
  const fiber = await load(second, (ctx) => {
    ctx.on("tool/before", () => ({ ask: "Really?" }));
  });
  expect((await registry()).toolHooks).toEqual([{ origin: first }, { origin: second }]);
  expect(await decideTool(declarations, { ...call, tool: "edit" })).toBe("deny");
  expect(await decideTool(declarations, call)).toEqual({ ask: "Really?" });
  await fiber.dispose();
  await load(second, (ctx) => {
    ctx.on("tool/before", () => {
      throw new Error("broken");
    });
  });
  await expect(decideTool(declarations, call)).rejects.toMatchObject({
    code: "hook_failed",
    message: `tool/before hook of ${second}: broken`,
  });
  await load(join(path, "odd.ts"), (ctx) => {
    ctx.on("tool/before", () => 42 as never);
  });
  // The throwing hook still comes first.
  await expect(decideTool(declarations, call)).rejects.toMatchObject({ code: "hook_failed" });
});

// spec: DMN-1224
// spec: DMN-1227
test("agent/call, window/closed, thread/stopped and daemon/stopping reach every listener; failures are logged", async () => {
  const { path, root, load } = await host();
  const heard: unknown[] = [];
  await load(join(path, "init.ts"), (ctx) => {
    ctx.on("agent/call", (call) => {
      heard.push(call.method);
    });
    ctx.on("agent/call", () => {
      throw new Error("bad listener");
    });
    ctx.on("window/closed", (windowId) => {
      heard.push(windowId);
    });
    ctx.on("thread/stopped", (threadId) => {
      heard.push(threadId);
    });
    ctx.on("daemon/stopping", async () => {
      await Promise.resolve();
      heard.push("stopping");
    });
    ctx.on("daemon/stopping", () => Promise.reject(new Error("no clean stop")));
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    emitAgentCall(root, { at: 1, threadId: "t1", client: "thread/t1", method: "files.read", params: {}, error: null });
    emitLifecycle(root, { event: "window/closed", windowId: 7 });
    emitLifecycle(root, { event: "thread/stopped", threadId: "t2" });
    expect(await emitStopping(root)).toBeNull();
    await Bun.sleep(0);
    expect(heard).toEqual(["files.read", 7, "t2", "stopping"]);
    expect(warn.mock.calls.map(([line]) => line)).toEqual(
      expect.arrayContaining([
        "a agent/call listener failed: Error: bad listener",
        "a daemon/stopping listener failed: Error: no clean stop",
      ]),
    );
  } finally {
    warn.mockRestore();
  }
});

const text = (value: string): ToolResult => ({ content: [{ type: "text", text: value }] });

// spec: DMN-1210
// spec: DMN-1211
// spec: DMN-1213
test("a declared tool runs with its partial results, fails on a throw or a wrong result, and stops when cancelled", async () => {
  const { path, load, declarations, registry } = await host();
  const updates: unknown[] = [];
  const runs = new ToolRuns(declarations, (update) => updates.push(update));
  const signals: AbortSignal[] = [];
  const started = Promise.withResolvers<void>();
  const fiber = await load(join(path, "init.ts"), (ctx) => {
    ctx.agents.tool({
      name: "greet",
      description: "Greets",
      parameters: { type: "object" } as never,
      readOnly: (args: unknown) => (args as { dry?: boolean }).dry === true,
      run: (args, { threadId, update }) => {
        update({ ...text("working"), details: { step: 1 } });
        const { who } = args as { who: string };
        if (who === "throw") throw new Error("no greeting");
        if (who === "wrong") return { content: [{ type: "video" }] } as never;
        if (who === "bad update") update({ content: "x" } as never);
        if (who === "unclonable") return { content: [], details: { f: () => {} } } as never;
        return { ...text(`hello ${who} in ${threadId}`), details: { who } };
      },
    });
    ctx.agents.tool({
      name: "wait",
      label: "Wait",
      description: "Waits",
      parameters: { type: "object" } as never,
      readOnly: true,
      run: (_args, { signal }) => {
        signals.push(signal);
        started.resolve();
        return new Promise<ToolResult>(() => {});
      },
    });
  });
  expect((await registry()).tools).toEqual([
    {
      name: "greet",
      label: "greet",
      description: "Greets",
      parameters: { type: "object" },
      readOnly: "per-call",
      origin: join(path, "init.ts"),
    },
    {
      name: "wait",
      label: "Wait",
      description: "Waits",
      parameters: { type: "object" },
      readOnly: true,
      origin: join(path, "init.ts"),
    },
  ]);
  const run = (runId: string, name: string, args: unknown) =>
    runs.run({ runId, name, threadId: "t1", toolCallId: `call-${runId}`, args });

  expect(await run("r1", "greet", { who: "Ada" })).toEqual({ ...text("hello Ada in t1"), details: { who: "Ada" } });
  expect(updates).toEqual([{ runId: "r1", partial: { ...text("working"), details: { step: 1 } } }]);
  await expect(run("r2", "greet", { who: "throw" })).rejects.toMatchObject({
    code: "tool_failed",
    message: "no greeting",
  });
  await expect(run("r3", "greet", { who: "wrong" })).rejects.toMatchObject({
    code: "tool_failed",
    message: expect.stringMatching(/^greet answered: \{\s+type: "video",\s+\} is no text or image block$/),
  });
  await expect(run("r4", "greet", { who: "bad update" })).rejects.toMatchObject({
    message: "greet: update(): expected { content: [...], details? }",
  });
  await expect(run("r5", "greet", { who: "unclonable" })).rejects.toMatchObject({
    message: expect.stringContaining("greet answered: not plain data"),
  });
  await expect(run("r6", "nope", {})).rejects.toMatchObject({ code: "not_found", message: "no agent tool nope" });

  // readOnly per call; a tool without the function says no.
  const call = (tool: string, args: unknown) => readOnlyCall(declarations, { threadId: "t1", tool, args });
  expect([call("greet", { dry: true }), call("greet", {}), call("greet", null), call("wait", {})]).toEqual([
    true,
    false,
    false,
    false,
  ]);

  // A cancel before the run keeps it from running; one during it aborts its signal.
  expect(runs.cancel({ runId: "early" })).toBeNull();
  await expect(run("early", "wait", {})).rejects.toMatchObject({ code: "aborted" });
  expect(signals).toEqual([]);
  const waiting = run("w1", "wait", {});
  await started.promise;
  await expect(run("w1", "wait", {})).rejects.toMatchObject({ code: "conflict" });
  runs.cancel({ runId: "w1" });
  await expect(waiting).rejects.toMatchObject({ code: "aborted", message: "wait was cancelled" });
  expect(signals[0]?.aborted).toBe(true);

  // Disposing the declaration removes the tool and aborts its running calls.
  const again = run("w2", "wait", {});
  await Bun.sleep(0);
  await fiber.dispose();
  await expect(again).rejects.toMatchObject({ code: "aborted" });
  expect((await registry()).tools).toEqual([]);
});

// spec: DMN-1212
test("a tool declaration with a taken or malformed name, or a wrong field, throws naming it", async () => {
  const { path, load } = await host();
  const base = { name: "mine", description: "Mine", parameters: { type: "object" }, run: () => text("") };
  const errors: string[] = [];
  await load(join(path, "init.ts"), (ctx) => {
    for (const definition of [
      { ...base, name: "has space" },
      { ...base, name: "read" },
      { ...base, name: "mcp__x__y" },
      { ...base, description: "" },
      { ...base, label: 1 },
      { ...base, readOnly: "yes" },
      { ...base, run: undefined },
      { ...base, parameters: { f: () => {} } },
      { ...base, parameters: [] },
    ]) {
      try {
        ctx.agents.tool(definition as never);
      } catch (error) {
        errors.push((error as Error).message);
      }
    }
  });
  expect(errors).toEqual([
    "agents.tool(has space): the name must be 1–64 letters, digits, _ or -",
    "agents.tool(read): `read` is a built-in tool's name",
    "agents.tool(mcp__x__y): `mcp__x__y` is a built-in tool's name",
    "agents.tool(mine): expected a description",
    "agents.tool(mine): the label is not a string",
    "agents.tool(mine): readOnly is neither a boolean nor a function",
    "agents.tool(mine): run is not a function",
    expect.stringMatching(/^agents\.tool\(mine\): the parameters are not plain data \(/),
    "agents.tool(mine): the parameters must be a JSON Schema object",
  ]);
});

// spec: DMN-1215
// spec: DMN-1216
// spec: DMN-1217
test("a declared scheme reads, lists, types and cuts its text; cancels abort it; a taken scheme throws", async () => {
  const { path, load, declarations, registry } = await host();
  const reads = new DeclaredReads(declarations);
  const signals: AbortSignal[] = [];
  const errors: string[] = [];
  const fiber = await load(join(path, "init.ts"), (ctx) => {
    ctx.agents.uri("pr", {
      description: "Pull requests",
      list: ({ folders }) => `open PRs of ${folders.join(", ")}`,
      read: (uri, { threadId, signal }) => {
        if (uri === "pr://json") return { text: "{}", contentType: "application/json" };
        if (uri === "pr://big") return "x".repeat(MAX_URI_TEXT + 5);
        if (uri === "pr://throw") throw new Error("no such PR");
        if (uri === "pr://odd") return { text: "x", contentType: "text/html" } as never;
        if (uri === "pr://none") return 42 as never;
        if (uri === "pr://wait") {
          signals.push(signal);
          return new Promise<string>(() => {});
        }
        return `${uri} for ${threadId}`;
      },
    });
    ctx.agents.uri("issue", { description: "Issues", read: (uri) => uri });
    for (const [scheme, definition] of [
      ["thread", { description: "x", read: () => "" }],
      ["Bad://", { description: "x", read: () => "" }],
      ["gh", { description: "x" }],
      ["gh", { description: "x", read: () => "", list: "all" }],
    ] as const) {
      try {
        ctx.agents.uri(scheme, definition as never);
      } catch (error) {
        errors.push((error as Error).message);
      }
    }
  });
  expect(errors).toEqual([
    "agents.uri(thread): thread:// is omfp's own",
    "agents.uri(Bad://): the scheme is lowercase letters, digits, +, - and ., no ://",
    "agents.uri(gh): expected { description: string, read(uri, call), list?(call) }",
    "agents.uri(gh): expected { description: string, read(uri, call), list?(call) }",
  ]);
  expect((await registry()).uris).toEqual([
    { scheme: "issue", description: "Issues", origin: join(path, "init.ts") },
    { scheme: "pr", description: "Pull requests", origin: join(path, "init.ts") },
  ]);
  const read = (readId: string, uri: string) => reads.uri({ readId, uri, threadId: "t1", folders: ["/repo"] });

  expect(await read("a", "pr://")).toEqual({ text: "open PRs of /repo", contentType: "text/markdown" });
  expect(await read("b", "pr://12")).toEqual({ text: "pr://12 for t1", contentType: "text/markdown" });
  // Without a list, the bare scheme is a read.
  expect(await read("c", "issue://")).toEqual({ text: "issue://", contentType: "text/markdown" });
  expect(await read("d", "pr://json")).toEqual({ text: "{}", contentType: "application/json" });
  const big = await read("e", "pr://big");
  expect(big.text.endsWith(`\n\n[cut at ${MAX_URI_TEXT} characters of ${MAX_URI_TEXT + 5}]`)).toBe(true);
  await expect(read("f", "pr://throw")).rejects.toMatchObject({ code: "read_failed", message: "no such PR" });
  await expect(read("g", "pr://odd")).rejects.toMatchObject({
    message: "pr:// answered: contentType is text/markdown, application/json or text/plain",
  });
  await expect(read("h", "pr://none")).rejects.toMatchObject({
    message: "pr:// answered: expected a string or { text, contentType? }",
  });
  await expect(read("i", "gh://1")).rejects.toMatchObject({ code: "not_found", message: "no URI scheme gh://" });

  expect(reads.cancel({ readId: "early" })).toBeNull();
  await expect(read("early", "pr://wait")).rejects.toMatchObject({ code: "aborted" });
  expect(signals).toEqual([]);
  const waiting = read("w", "pr://wait");
  await Bun.sleep(0);
  await expect(read("w", "pr://wait")).rejects.toMatchObject({ code: "conflict" });
  reads.cancel({ readId: "w" });
  await expect(waiting).rejects.toMatchObject({ code: "aborted", message: "reading pr://wait was cancelled" });
  expect(signals[0]?.aborted).toBe(true);

  const again = read("w2", "pr://wait");
  await Bun.sleep(0);
  await fiber.dispose();
  await expect(again).rejects.toMatchObject({ code: "aborted" });
  expect((await registry()).uris).toEqual([]);
});

test("an error reads as its message; a build error's messages name their file, line and column", () => {
  const build = (message: string, position?: { file: string; line: number; column: number }) =>
    Object.assign(new Error(message), { name: "BuildMessage", position });
  expect(describeError(new Error("plain"))).toBe("plain");
  expect(describeError("text")).toBe("text");
  expect(
    describeError(
      new AggregateError([build("Unexpected }", { file: "/w/init.ts", line: 3, column: 7 }), build("No position")]),
    ),
  ).toBe("/w/init.ts:3:7: Unexpected }\nNo position");
  expect(describeError(build("x", { file: "/w/a.ts", line: 1, column: 2 }), ({ line }) => `line ${line}`)).toBe(
    "line 1: x",
  );
  expect(describeError(new AggregateError([]))).toBe("");
});
