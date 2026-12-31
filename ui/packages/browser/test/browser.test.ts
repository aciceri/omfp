// `@omfp/browser` against a headless Chromium (the dev shell's on Linux; elsewhere one on PATH, skipped without) and
// a page this test serves on loopback: the tool's actions, the plugin's lazy start and its cleanup, attaching to a
// Chromium started elsewhere, the plugin without any Chromium, and the tool through a faux-model thread of a real
// daemon.

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withBrowserFonts } from "../../../test/browser-fonts.ts";
import type { AgentToolDefinition, ToolResult, ToolRunCall } from "../../daemon/src/workspace/api.ts";
import { agents, callTool, newThread, stateOf } from "../../daemon/test/agents/support.ts";
import { within } from "../../daemon/test/kernel/support.ts";
import browser, { type BrowserOptions, NO_CHROMIUM } from "../src/index.ts";
import { failedStart, findChromium } from "../src/launch.ts";
import { ACTIONS } from "../src/tool.ts";
import type { TabInfo } from "../src/widget/tab.ts";

const chromium = findChromium();
/** Off Linux the dev shell has no Chromium: the tests needing one skip there without one. On Linux they always run. */
const noChromium = chromium === undefined && process.platform !== "linux";

// Include the workspace worker that runs the plugin and the separate browser we attach to.
withBrowserFonts();

const PAGES: Record<string, string> = {
  "/": `<!doctype html><title>Fixture</title><h1>Hello</h1><a href="/next">Next page</a>
<input id="q" aria-label="Query" onkeydown="if (event.key === 'Enter') document.getElementById('out').textContent = 'entered ' + this.value">
<button onclick="document.getElementById('out').textContent = 'clicked ' + document.getElementById('q').value">Go</button>
<p id="out"></p><script>setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<p id="late">Late</p>'), 300)</script>`,
  "/next": `<!doctype html><title>Next</title><h1>Second</h1>`,
};

let server: ReturnType<typeof Bun.serve>;
let origin: string;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const page = PAGES[new URL(request.url).pathname];
      return page === undefined
        ? new Response("not found", { status: 404 })
        : new Response(page, { headers: { "content-type": "text/html" } });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server.stop(true));

/** What the plugin declared in a fake context, and how to dispose it. */
interface Applied {
  tool: AgentToolDefinition | undefined;
  methods: Map<string, (params: unknown) => unknown>;
  widgets: Map<string, string>;
  stopping(): Promise<void>;
  dispose(): Promise<void>;
}

/** Applies the plugin with `options` to a context recording its declarations. */
function applied(options: BrowserOptions): Applied {
  const disposers: (() => unknown)[] = [];
  const stopping: (() => void | Promise<void>)[] = [];
  const result: Applied = {
    tool: undefined,
    methods: new Map(),
    widgets: new Map(),
    async stopping() {
      await Promise.all(stopping.map((listener) => listener()));
    },
    async dispose() {
      for (const dispose of disposers.splice(0)) await dispose();
    },
  };
  const ctx = {
    on: (event: string, listener: () => void | Promise<void>) => {
      if (event === "daemon/stopping") stopping.push(listener);
    },
    effect: (execute: () => () => unknown) => disposers.push(execute()),
    agents: {
      tool: (definition: AgentToolDefinition) => {
        result.tool = definition;
      },
    },
    methods: { define: (name: string, handler: (params: unknown) => unknown) => result.methods.set(name, handler) },
    widgets: { define: (name: string, path: string) => result.widgets.set(name, path) },
  };
  browser.apply(ctx as never, options);
  return result;
}

/** Runs one action of the declared tool. */
async function act(plugin: Applied, args: Record<string, unknown>): Promise<ToolResult> {
  if (plugin.tool === undefined) throw new Error("no browser tool");
  const call: ToolRunCall = { threadId: "t-1", toolCallId: "c-1", signal: new AbortController().signal, update() {} };
  return await plugin.tool.run(args as never, call);
}

function textOf(result: ToolResult): string {
  return result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/** The pids of the Chromium processes this plugin started (their profile is one of its temporary folders). */
function startedChromiums(only: "group" | "watchdog" = "group"): number[] {
  return readdirSync("/proc").flatMap((entry) => {
    if (!/^\d+$/.test(entry)) return [];
    try {
      const arguments_ = readFileSync(`/proc/${entry}/cmdline`, "utf8");
      if (only === "watchdog" && !arguments_.includes("\0omfp-browser\0")) return [];
      return /\0--user-data-dir=[^\0]*\/omfp-browser-[A-Za-z0-9]{6}\0/.test(arguments_) ? [Number(entry)] : [];
    } catch {
      return [];
    }
  });
}

/** Resolves once none of `pids` runs. */
async function gone(pids: number[]): Promise<void> {
  const alive = () => pids.filter((pid) => startedChromiums().includes(pid));
  await within(
    "the browser's processes to end",
    (async () => {
      // The processes are the system's: nothing to await but their absence.
      while (alive().length > 0) await Bun.sleep(50);
    })(),
    () => JSON.stringify(alive()),
    10_000,
  );
}

// spec: AGT-426
test("only tabs, screenshot, wait and scroll run unasked by default; readOnlyActions changes the list", () => {
  // Attaching starts nothing until the first call, so the declarations need no Chromium.
  const readOnly = (options: BrowserOptions) => {
    const check = applied({ connect: "http://127.0.0.1:9", ...options }).tool?.readOnly;
    if (typeof check !== "function") throw new Error("no per-call readOnly");
    return ACTIONS.filter((action) => check({ action } as never));
  };
  expect(readOnly({})).toEqual(["tabs", "scroll", "screenshot", "wait"]);
  expect(readOnly({ readOnlyActions: ["evaluate", "tabs"] })).toEqual(["tabs", "evaluate"]);
});

// spec: AGT-417
test("without a Chromium the plugin declares nothing and logs one warning", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const plugin = applied({ executable: "no-such-chromium-anywhere" });
    expect([plugin.tool, plugin.methods.size, plugin.widgets.size]).toEqual([undefined, 0, 0]);
    expect(warn.mock.calls).toEqual([[NO_CHROMIUM]]);
  } finally {
    warn.mockRestore();
  }
});

// spec: AGT-419
test("a failed browser start retains the cause even if cleanup also fails", async () => {
  const start = new Error("no endpoint");
  const cleanup = new Error("profile still busy");
  await expect(failedStart(start, async () => {})).rejects.toBe(start);
  const failure = await failedStart(start, async () => {
    throw cleanup;
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  if (!(failure instanceof AggregateError)) throw failure;
  expect(failure.errors[0]).toBe(start);
  expect(failure.errors[1]).toBe(cleanup);
  expect(failure.message).toContain("cleanup");
});

// spec: AGT-419, DMN-1227
test("stopping during discovery or handshake ends the call and a stale tool cannot reconnect", async () => {
  for (const [protocol, end] of [
    ["http:", "stopping"],
    ["ws:", "dispose"],
  ] as const) {
    const request = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<Response>();
    let requests = 0;
    const endpoint = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests++;
        request.resolve();
        return reply.promise;
      },
    });
    const url = new URL(endpoint.url);
    url.protocol = protocol;
    const plugin = applied({ connect: url.origin });
    const open = () => act(plugin, { action: "open", url: "about:blank" });
    try {
      const opening = open().catch((error: unknown) => error);
      await within("the plugin to ask for the DevTools endpoint", request.promise);
      await within("the plugin to stop", plugin[end]());
      // Still no reply. The plugin has to cancel its own request.
      const failure = await within("the pending call to end with the plugin", opening, () => end, 2_000);
      expect(failure instanceof Error ? failure.message : undefined).toContain("browser plugin");
      reply.resolve(new Response(null, { status: 503 }));
      await expect(open()).rejects.toThrow("browser plugin");
      expect(requests).toBe(1);
    } finally {
      reply.resolve(new Response(null, { status: 503 }));
      await plugin.dispose();
      await endpoint.stop(true);
    }
  }
}, 12_000);

describe.skipIf(noChromium)("with Chromium", () => {
  // spec: AGT-417, AGT-418, AGT-419
  // spec-platform: linux
  test("the tool opens, clicks, types, presses, evaluates and screenshots; dispose ends the browser", async () => {
    const before = startedChromiums();
    const plugin = applied({ headless: true });
    expect(plugin.tool?.name).toBe("browser");
    expect(plugin.widgets.get("browser")).toEndWith("/src/widget/index.tsx");
    try {
      expect(textOf(await act(plugin, { action: "tabs" }))).toBe("No tab is open.");
      expect(startedChromiums()).toEqual(before);

      const opened = textOf(await act(plugin, { action: "open", url: `${origin}/` }));
      expect(opened).toStartWith(`[tab 1] ${origin}/ — Fixture`);
      for (const line of ['- heading "Hello"', '- link "Next page"', '- textbox "Query"', '- button "Go"']) {
        expect(opened).toContain(line);
      }

      expect(textOf(await act(plugin, { action: "type", selector: "#q", text: "hi" }))).toContain(
        'textbox "Query" = "hi"',
      );
      await act(plugin, { action: "click", text: "Go" });
      const clicked = await act(plugin, { action: "evaluate", js: "document.getElementById('out').textContent" });
      expect(textOf(clicked)).toStartWith('Result: "clicked hi"');
      await act(plugin, { action: "type", selector: "#q", text: "!" });
      await act(plugin, { action: "press", key: "Enter" });
      expect(textOf(await act(plugin, { action: "evaluate", js: "out.textContent" }))).toStartWith(
        'Result: "entered hi!"',
      );
      expect(textOf(await act(plugin, { action: "wait", selector: "#late" }))).toContain('text "Late"');

      const shot = await act(plugin, { action: "screenshot" });
      const image = shot.content.find((block) => block.type === "image");
      expect(image?.type === "image" && image.mimeType === "image/png" && image.data.length > 100).toBe(true);
      const listTabs = plugin.methods.get("browser.tabs");
      if (listTabs === undefined) throw new Error("no browser.tabs method");
      const { tabs } = (await listTabs({})) as { tabs: TabInfo[] };
      expect(tabs).toEqual([
        {
          id: "1",
          url: `${origin}/`,
          title: "Fixture",
          lastAction: "screenshot",
          screenshot: expect.stringMatching(/^data:image\/png;base64,/),
          current: true,
        },
      ]);

      const next = textOf(await act(plugin, { action: "click", text: "Next page" }));
      expect(next).toStartWith(`[tab 1] ${origin}/next — Next`);
      expect(next).toContain('- heading "Second"');
      await expect(act(plugin, { action: "click", selector: "#missing" })).rejects.toThrow(
        "no element matches #missing",
      );
      expect(textOf(await act(plugin, { action: "close" }))).toBe("Closed tab 1.");
      await expect(act(plugin, { action: "scroll" })).rejects.toThrow("no tab is open");
    } finally {
      const started = startedChromiums().filter((pid) => !before.includes(pid));
      expect(started.length).toBeGreaterThan(0);
      await plugin.dispose();
      await gone(started);
    }
  }, 60_000);

  // spec: AGT-419
  // spec-platform: linux
  test("attached to a running Chromium, the plugin closes only its own tabs and leaves the browser running", async () => {
    const profile = mkdtempSync(join(tmpdir(), "omfp-cdp-attach-"));
    const own: ChildProcess = spawn(
      chromium ?? "",
      ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "about:blank"],
      { stdio: "ignore" },
    );
    try {
      const port = await within(
        "Chromium's DevTools port",
        (async () => {
          for (;;) {
            try {
              const [found] = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n");
              if (found) return found.trim();
            } catch {
              // Not written yet: Chromium writes it once it listens.
            }
            await Bun.sleep(50);
          }
        })(),
        () => "",
        20_000,
      );
      const address = `http://127.0.0.1:${port}`;
      const plugin = applied({ connect: address });
      expect(textOf(await act(plugin, { action: "open", url: `${origin}/next` }))).toContain('- heading "Second"');
      const pages = async () =>
        ((await (await fetch(`${address}/json/list`)).json()) as { url: string }[]).map((page) => page.url);
      expect(await pages()).toContain(`${origin}/next`);
      await plugin.stopping();
      await plugin.dispose();
      await within(
        "the plugin's tab to close",
        (async () => {
          // Chromium closes a target after answering `Target.closeTarget`: its list is polled.
          while ((await pages()).includes(`${origin}/next`)) await Bun.sleep(50);
        })(),
      );
      expect(own.exitCode).toBeNull();
    } finally {
      own.kill("SIGKILL");
      rmSync(profile, { recursive: true, force: true });
    }
  }, 60_000);

  // spec: AGT-418, AGT-419
  // spec-platform: linux
  test("a thread's agent drives the browser of an init file's plugin; the daemon's stop ends it", async () => {
    const before = startedChromiums();
    let started: number[];
    let watchdogs: number[];
    const a = await agents({
      ".omfp/init.ts": `import browser from "@omfp/browser";\nexport default (ctx) => {\n  ctx.plugin(browser, { headless: true });\n};\n`,
    });
    try {
      const thread = await newThread(a);
      const opened = await callTool(a, thread, "browser", { action: "open", url: `${origin}/` });
      expect(opened).toMatchObject({ isError: false, text: expect.stringContaining('- heading "Hello"') });
      expect(await callTool(a, thread, "browser", { action: "screenshot" })).toMatchObject({ isError: false });
      const result = stateOf(a, thread).transcript.findLast(({ message }) => message.role === "toolResult")?.message;
      const content = result?.role === "toolResult" ? (result.content ?? []) : [];
      expect(content.some((block) => block.type === "image")).toBe(true);
      const { tabs } = (await a.client.call("workspace.call", {
        workspaceId: a.workspaceId,
        method: "browser.tabs",
        params: {},
      })) as { tabs: TabInfo[] };
      expect(tabs.map(({ title, lastAction }) => ({ title, lastAction }))).toEqual([
        { title: "Fixture", lastAction: "screenshot" },
      ]);
      started = startedChromiums().filter((pid) => !before.includes(pid));
      watchdogs = startedChromiums("watchdog").filter((pid) => started.includes(pid));
    } finally {
      await a.cleanup();
    }
    // The daemon waits for the watchdog. Descendants can still be finishing their exit.
    expect(watchdogs).toHaveLength(1);
    expect(startedChromiums("watchdog").filter((pid) => watchdogs.includes(pid))).toEqual([]);
    await gone(started);
  }, 60_000);
});
