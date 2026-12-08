// Offline CDP tests for the dedicated Claude browser.

import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createClaudeBrowser } from "../../src/live/claude-browser.ts";

type Call = { id: number; method: string; params: Record<string, unknown>; sessionId?: string };
const origin = "https://claude.ai";
const expires = 4_102_444_800; // Seconds, 2100-01-01.
const fakeCookie = {
  name: "sessionKey",
  value: "fake-token.v1%_=-",
  domain: "claude.ai",
  path: "/",
  secure: true,
  httpOnly: true,
  session: false,
  expires,
};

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
    cookies: [] as unknown[],
    silence: "",
    fail: "",
    stopOnClose: true,
  };
  function send(message: unknown) {
    const bytes = Buffer.from(`${JSON.stringify(message)}\0`);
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
      case "Network.getCookies":
        result = { cookies: state.cookies };
        break;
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

// spec: DMN-1610
test("launches only on explicit login, using the configured headed browser and private persistent profile", async () => {
  await setup(async ({ browser, calls, launches }, dataDir) => {
    expect(await browser.readSession()).toBeUndefined();
    expect(launches).toEqual([]);
    expect(calls).toEqual([]);
    await Promise.all([browser.login(), browser.login()]);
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
    expect(await browser.readSession()).toBeUndefined();
    await expect(browser.login()).rejects.toThrow("closed");
  });
});

// spec: DMN-1610
test("rejects a symlink profile without touching the destination or launching Chrome", async () => {
  await setup(async ({ browser, launches }, dataDir) => {
    const shared = join(dataDir, "shared");
    await mkdir(shared, { mode: 0o755 });
    await symlink(shared, join(dataDir, "claude-browser"));
    await expect(browser.login()).rejects.toThrow("profile");
    expect((await stat(shared)).mode & 0o777).toBe(0o755);
    expect(launches).toEqual([]);
  });
});

// spec: DMN-1610
test("reads only cookies for fixed Claude speech URLs through the already-open Claude tab", async () => {
  await setup(async ({ browser, calls, state, child, launches }) => {
    state.targets = [
      { type: "page", url: "https://claude.ai.example.org/", targetId: "unrelated" },
      { type: "page", url: "http://claude.ai/", targetId: "insecure" },
      { type: "page", url: "https://claude.ai:444/", targetId: "other-port" },
      { type: "iframe", url: origin, targetId: "iframe" },
      { type: "page", url: "https://claude.ai/new", targetId: "trusted" },
    ];
    state.cookies = [fakeCookie, { ...fakeCookie, name: "cf_clearance", value: "ünrelated" }];
    await browser.login();
    expect(calls.splice(0).map(({ method }) => method)).toEqual(["Target.getTargets", "Target.activateTarget"]);
    expect(await browser.readSession()).toEqual({
      cookie: `sessionKey=${fakeCookie.value}`,
      expiresAt: expires * 1000,
    });
    expect(calls.map(({ method, params, sessionId }) => [method, params, sessionId])).toEqual([
      ["Target.getTargets", {}, undefined],
      ["Target.attachToTarget", { targetId: "trusted", flatten: true }, undefined],
      [
        "Network.getCookies",
        { urls: [`${origin}/api/ws/speech_to_text/voice_stream`, `${origin}/api/ws/text_to_speech/text_stream`] },
        "page-session",
      ],
      ["Target.detachFromTarget", { sessionId: "page-session" }, undefined],
    ]);
    child.emit("exit", 0, null);
    expect(await browser.readSession()).toBeUndefined();
    expect(launches).toHaveLength(1);
    expect(calls).toHaveLength(4);
  });
});

// spec: DMN-1610
test("ignores cookies not suitable for both endpoints and takes the shortest expiry", async () => {
  await setup(async ({ browser, state }) => {
    await browser.login();
    state.cookies = [
      ...[
        { name: "cf_clearance" },
        { name: "other-auth" },
        { domain: ".claude.ai.example.com" },
        { domain: "app.claude.ai" },
        { path: "/api/ws/speech_to_text" },
        { path: "/api/w" },
        { secure: false },
        { httpOnly: false },
        { partitionKey: { topLevelSite: origin, hasCrossSiteAncestor: false } },
        { partitionKeyOpaque: true },
        { value: "fake; injected=1" },
        { value: "fake\n" },
        { value: '"fake"' },
        { value: "" },
        { expires: 1 },
        { expires: "4102444800" },
      ].map((variant) => ({ ...fakeCookie, ...variant })),
      null,
    ];
    expect(await browser.readSession()).toBeUndefined();
    state.cookies = [
      {
        ...fakeCookie,
        name: "sessionKeyLC",
        value: "fake-lc",
        domain: ".claude.ai",
        path: "/api/ws/",
        expires: expires - 1,
      },
      fakeCookie,
    ];
    expect(await browser.readSession()).toEqual({
      cookie: `sessionKey=${fakeCookie.value}; sessionKeyLC=fake-lc`,
      expiresAt: (expires - 1) * 1000,
    });
    state.cookies.push({ ...fakeCookie, name: "sessionKeyV3", value: "fake-v3", session: true, expires: -1 });
    state.cookies.push({ ...fakeCookie, name: "sessionKeyV3LC", value: "fake-v3-lc", session: true, expires: -1 });
    expect(await browser.readSession()).toEqual({
      cookie: `sessionKey=${fakeCookie.value}; sessionKeyLC=fake-lc; sessionKeyV3=fake-v3; sessionKeyV3LC=fake-v3-lc`,
      expiresAt: 0,
    });
    state.cookies.push({ ...fakeCookie, path: "/api", value: "fake-ambiguous" });
    expect(await browser.readSession()).toBeUndefined();
  });
});

// spec: DMN-1610
test("explicit login surfaces the same tab without disrupting an ongoing sign-in", async () => {
  await setup(async ({ browser, calls, state }) => {
    await browser.login();
    const tab = state.targets[0];
    if (!tab) throw new Error("Expected a tab");
    tab.url = "https://login.example/?private-query";
    expect(await browser.readSession()).toBeUndefined();
    expect(calls.some(({ method }) => method === "Network.getCookies")).toBe(false);
    await browser.login();
    expect(calls.filter(({ method }) => method === "Target.activateTarget").map(({ params }) => params)).toEqual([
      { targetId: "claude-tab" },
      { targetId: "claude-tab" },
    ]);
    expect(calls.filter(({ method }) => method === "Target.createTarget")).toHaveLength(1);
    expect(calls.some(({ method }) => method === "Page.navigate" || method === "Runtime.evaluate")).toBe(false);
  });
});

// spec: DMN-1610
test("fails a silent command within its deadline and stops when the browser ignores close", async () => {
  await setup(async ({ browser, signals, state }) => {
    state.silence = "Target.getTargets";
    await expect(browser.login()).rejects.toThrow("timed out");
    state.stopOnClose = false;
    await browser.close();
    expect(signals).toEqual(["SIGTERM"]);
  }, 30);
});

// spec: DMN-1610
test("redacts protocol errors and cancels in-flight calls on disposal", async () => {
  await setup(async ({ browser, child, state }) => {
    state.fail = "Target.getTargets";
    await expect(browser.login()).rejects.toThrow(/^Claude browser command failed$/);
    state.fail = "";
    await browser.login();
    state.fail = "Network.getCookies";
    expect(await browser.readSession()).toBeUndefined();
    state.fail = "";
    state.silence = "Network.getCookies";
    const arrived = new Promise<void>((resolve) => child.once("call:Network.getCookies", resolve));
    const reading = browser.readSession();
    await arrived;
    await browser.close();
    expect(await reading).toBeUndefined();
  });
});

// spec: DMN-1610
test("bounds CDP framing and rejects malformed traffic without exposing it", async () => {
  await setup(async ({ browser, child, state, toHost }) => {
    state.silence = "Target.getTargets";
    const arrived = new Promise<void>((resolve) => child.once("call:Target.getTargets", resolve));
    const opening = browser.login();
    void opening.catch(() => {});
    await arrived;
    toHost.write(Buffer.alloc(9 * 1024 * 1024, 97));
    await expect(opening).rejects.toThrow(/^Invalid Claude browser response$/);
  });
});
