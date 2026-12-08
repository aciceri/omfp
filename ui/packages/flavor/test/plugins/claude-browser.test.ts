// Offline CDP tests for the dedicated Claude browser.

import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { runInNewContext } from "node:vm";
import { ClaudeLoginRequired, createClaudeBrowser } from "../../src/live/claude-browser.ts";

type Call = { id: number; method: string; params: Record<string, unknown>; sessionId?: string };
const origin = "https://claude.ai";

async function setup(use: (fake: ReturnType<typeof makeFake>, dataDir: string) => Promise<void>, timeoutMs = 1000) {
  const dataDir = await mkdtemp(join(tmpdir(), "omfp-claude-test-"));
  const fake = makeFake(dataDir, timeoutMs);
  try {
    await use(fake, dataDir);
  } finally {
    await fake.browser.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

function makeFake(dataDir: string, timeoutMs: number) {
  const fromHost = new PassThrough();
  const toHost = new PassThrough();
  const child = new EventEmitter();
  const calls: Call[] = [];
  const launches: unknown[] = [];
  const signals: string[] = [];
  const state = {
    targets: [] as { type: string; url: string; targetId: string }[],
    frameUrl: origin,
    evaluationOrigin: origin,
    evaluationPath: "/new",
    childFrame: false,
    noContext: false,
    silence: "",
    fail: "",
    stopOnClose: true,
  };
  function send(...messages: unknown[]) {
    const bytes = Buffer.from(messages.map((message) => `${JSON.stringify(message)}\0`).join(""));
    const split = Math.max(1, bytes.indexOf(Buffer.from("ü")) + 1);
    toHost.write(bytes.subarray(0, split));
    toHost.write(bytes.subarray(split));
  }
  fromHost.on("data", (bytes: Buffer) => {
    const packet = bytes.toString();
    if (!packet.endsWith("\0")) throw new Error("Unframed CDP call");
    const call: Call = JSON.parse(packet.slice(0, -1));
    const { id, method, params, sessionId } = call;
    calls.push(call);
    child.emit(`call:${method}`);
    if (method === state.silence) return;
    if (method === state.fail) {
      send({ id, sessionId, error: { message: "credential that must not escape" } });
      return;
    }
    let result: unknown = {};
    switch (method) {
      case "Target.getTargets":
        result = { targetInfos: state.targets };
        break;
      case "Target.createTarget":
        state.targets.push({ type: "page", url: String(params.url), targetId: "claude-tab" });
        result = { targetId: "claude-tab" };
        break;
      case "Target.attachToTarget":
        result = { sessionId: "page-session" };
        break;
      case "Page.getFrameTree":
        result = {
          frameTree: { frame: { id: "root", url: state.frameUrl, securityOrigin: new URL(state.frameUrl).origin } },
        };
        break;
      case "Runtime.enable":
        send(
          {
            sessionId,
            method: "Runtime.executionContextCreated",
            params: { context: { uniqueId: "child-context", auxData: { isDefault: true, frameId: "child" } } },
          },
          ...(state.noContext
            ? []
            : [
                {
                  sessionId,
                  method: "Runtime.executionContextCreated",
                  params: {
                    context: { uniqueId: "root-context", origin, auxData: { isDefault: true, frameId: "root" } },
                  },
                },
              ]),
          { id, sessionId, result },
        );
        return;
      case "Runtime.evaluate": {
        const window: { top?: object } = {};
        window.top = state.childFrame ? {} : window;
        const value = runInNewContext(String(params.expression), {
          window,
          location: { origin: state.evaluationOrigin, pathname: state.evaluationPath },
        });
        void Promise.resolve(value).then((value) => send({ id, sessionId, result: { result: { value } } }));
        return;
      }
      case "Browser.close":
        if (state.stopOnClose) queueMicrotask(() => child.emit("exit", 0, null));
        break;
    }
    send({ id, sessionId, result });
  });
  const browser = createClaudeBrowser(
    { binary: "/configured/chromium", dataDir, timeoutMs },
    {
      spawn(binary, args, options) {
        launches.push({ binary, args, options });
        return Object.assign(child, {
          stdio: [null, null, null, fromHost, toHost],
          kill(signal: string) {
            signals.push(signal);
            child.emit("exit", null, signal);
            return true;
          },
        });
      },
    },
  );
  return { browser, calls, child, launches, signals, state, toHost };
}

// spec: DMN-1605
test("launches only the configured headed browser with a private persistent profile and pipe", async () => {
  await setup(async ({ browser, calls, launches }, dataDir) => {
    await Promise.all([browser.open(), browser.ensure()]);
    const profile = join(dataDir, "claude-browser");
    expect(launches).toEqual([
      {
        binary: "/configured/chromium",
        args: [
          "--remote-debugging-pipe",
          `--user-data-dir=${profile}`,
          "--no-first-run",
          "--no-default-browser-check",
          "--no-startup-window",
        ],
        options: { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], shell: false },
      },
    ]);
    expect((await stat(profile)).mode & 0o777).toBe(0o700);
    expect(calls.filter(({ method }) => method === "Target.createTarget")).toHaveLength(1);
    await browser.close();
    await browser.close();
    expect(calls.filter(({ method }) => method === "Browser.close")).toHaveLength(1);
    expect((await stat(profile)).isDirectory()).toBe(true);
    await expect(browser.ensure()).rejects.toThrow("closed");
  });
});

// spec: DMN-1605
test("rejects a symlink profile without touching the destination or launching Chrome", async () => {
  await setup(async ({ browser, launches }, dataDir) => {
    const shared = join(dataDir, "shared");
    await mkdir(shared, { mode: 0o755 });
    await symlink(shared, join(dataDir, "claude-browser"));
    await expect(browser.open()).rejects.toThrow("profile");
    expect((await stat(shared)).mode & 0o777).toBe(0o755);
    expect(launches).toEqual([]);
  });
});

// spec: DMN-1605
test("selects an exact-origin top-level page and evaluates via its unique main context", async () => {
  await setup(async ({ browser, calls, state }) => {
    state.targets = [
      { type: "page", url: "https://claude.ai.example.org/", targetId: "unrelated" },
      { type: "page", url: "http://claude.ai/", targetId: "insecure" },
      { type: "page", url: "https://claude.ai:444/", targetId: "other-port" },
      { type: "iframe", url: origin, targetId: "iframe" },
      { type: "page", url: "https://claude.ai/new", targetId: "trusted" },
    ];
    expect(await browser.eval<string>("Promise.resolve('Grün')")).toBe("Grün");
    expect(calls.find(({ method }) => method === "Target.attachToTarget")?.params).toEqual({
      targetId: "trusted",
      flatten: true,
    });
    expect(calls.find(({ method }) => method === "Runtime.evaluate")?.params.uniqueContextId).toBe("root-context");
    expect(calls.some(({ method }) => method === "Target.detachFromTarget")).toBe(true);

    state.noContext = true;
    await expect(browser.eval("1")).rejects.toThrow("Claude page");
    state.noContext = false;
    state.frameUrl = "https://unrelated.example/";
    await expect(browser.eval("1")).rejects.toThrow("Claude page");
    expect(calls.filter(({ method }) => method === "Runtime.evaluate")).toHaveLength(1);

    state.frameUrl = origin;
    state.evaluationOrigin = "https://unrelated.example";
    await expect(browser.eval("(() => { throw Error('guard did not run') })()")).rejects.toThrow("Claude page");
    state.evaluationOrigin = origin;
    state.childFrame = true;
    await expect(browser.eval("(() => { throw Error('guard did not run') })()")).rejects.toThrow("Claude page");
  });
});

// spec: DMN-1605
test("signals login only on the confirmed top-level Claude login route", async () => {
  await setup(async ({ browser, calls, state }) => {
    state.frameUrl = `${origin}/login?private-query`;
    await expect(browser.eval("1")).rejects.toBeInstanceOf(ClaudeLoginRequired);
    expect(calls.some(({ method }) => method === "Runtime.evaluate")).toBe(false);

    state.frameUrl = `${origin}/new`;
    state.evaluationPath = "/login";
    await expect(browser.eval("(() => { throw Error('guard did not run') })()")).rejects.toBeInstanceOf(
      ClaudeLoginRequired,
    );

    state.evaluationPath = "/login-help";
    expect(await browser.eval("403")).toBe(403);
    state.frameUrl = "https://unrelated.example/login";
    await expect(browser.eval("1")).rejects.not.toBeInstanceOf(ClaudeLoginRequired);
  });
});

// spec: DMN-1605
test("explicit login surfaces the same tab without disrupting an ongoing sign-in", async () => {
  await setup(async ({ browser, calls, state }) => {
    await browser.login();
    const tab = state.targets[0];
    if (!tab) throw new Error("Expected a tab");
    tab.url = "https://login.example/?private-query";
    await expect(browser.eval("1")).rejects.toThrow("Claude page");
    await browser.login();
    expect(calls.filter(({ method }) => method === "Target.activateTarget").map(({ params }) => params)).toEqual([
      { targetId: "claude-tab" },
      { targetId: "claude-tab" },
    ]);
    expect(calls.filter(({ method }) => method === "Target.createTarget")).toHaveLength(1);
    expect(calls.some(({ method }) => method === "Page.navigate" || method === "Runtime.evaluate")).toBe(false);
  });
});

// spec: DMN-1605
test("fails a silent command within its deadline and stops when the browser ignores close", async () => {
  await setup(async ({ browser, signals, state }) => {
    state.silence = "Target.getTargets";
    await expect(browser.ensure()).rejects.toThrow("timed out");
    state.stopOnClose = false;
    await browser.close();
    expect(signals).toEqual(["SIGTERM"]);
  }, 30);
});

// spec: DMN-1605
test("redacts protocol errors and cancels in-flight calls on disposal", async () => {
  await setup(async ({ browser, child, state }) => {
    state.fail = "Target.getTargets";
    await expect(browser.ensure()).rejects.toThrow(/^Claude browser command failed$/);
    state.fail = "";
    state.silence = "Target.getTargets";
    const arrived = new Promise<void>((resolve) => child.once("call:Target.getTargets", resolve));
    const opening = browser.open();
    void opening.catch(() => {});
    await arrived;
    await browser.close();
    await expect(opening).rejects.toThrow("closed");
  });
});

// spec: DMN-1605
test("bounds CDP framing and rejects malformed traffic without exposing it", async () => {
  await setup(async ({ browser, child, state, toHost }) => {
    state.silence = "Target.getTargets";
    const arrived = new Promise<void>((resolve) => child.once("call:Target.getTargets", resolve));
    const opening = browser.open();
    void opening.catch(() => {});
    await arrived;
    toHost.write(Buffer.alloc(9 * 1024 * 1024, 97));
    await expect(opening).rejects.toThrow(/^Invalid Claude browser response$/);
  });
});
