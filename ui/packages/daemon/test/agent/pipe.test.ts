// The actual child process and byte stream (DMN-1730).
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { admission, profileEnvironment } from "../../src/native/account.ts";
import { readFrames } from "../../src/native/frames.ts";
import { type Channel, openPipe } from "../../src/native/pipe.ts";
import { Signals } from "../workspace/harness.ts";

async function withPipe(check: (channel: Channel, inbox: Signals<unknown>, cwd: string) => Promise<void>) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "omfp-native-")));
  const inbox = new Signals<unknown>();
  const command = [process.execPath, fileURLToPath(new URL("../fixtures/native-pipe.ts", import.meta.url))];
  const channel = openPipe(
    {
      cwd,
      command,
      env: profileEnvironment("codex", { home: cwd }, { PATH: "/usr/bin", OMFP_TEST_SHOULD_STAY_PRIVATE: "hidden" }),
    },
    (v) => inbox.push(v),
    512,
  );
  try {
    await check(channel, inbox, cwd);
  } finally {
    await channel.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}

// spec: DMN-1730
test("only the chosen account reaches a native process and records survive a split UTF-8 character", async () => {
  const environment = {
    HOME: "/other",
    CODEX_HOME: "/other",
    CLAUDE_CONFIG_DIR: "/else",
    PATH: "/bin",
    ANTHROPIC_API_KEY: "test-only",
    OPENAI_API_KEY: "test-only",
  };
  const rules = profileEnvironment("claude", { home: "/home/selected" }, environment);
  expect(rules).toMatchObject({ HOME: "/home/selected", CLAUDE_CONFIG_DIR: "/home/selected/.claude" });
  expect(rules).not.toHaveProperty("CODEX_HOME");
  expect(JSON.stringify(rules)).not.toContain("test-only");
  await withPipe(async (channel, inbox, cwd) => {
    channel.send({ op: "inspect" });
    channel.send({ op: "split" });
    expect(await inbox.next()).toEqual({ home: cwd, auth: null, cwd });
    expect(await inbox.next()).toEqual({ reply: "☀" });
    await channel.close();
    expect(() => channel.send({ op: "split" })).toThrow("closed");
  });
});

// spec: DMN-1730
test("oversize input never writes, and malformed, oversized or truncated output retires just its child", async () => {
  for (const [op, reason] of [
    ["bad", "invalid"],
    ["large", "oversize"],
    ["truncated", "truncated"],
    ["exit", "exit"],
  ] as const) {
    await withPipe(async (channel, inbox) => {
      expect(() => channel.send({ text: "x".repeat(513) })).toThrow("too large");
      channel.send({ op });
      const outcome = await channel.closed;
      expect(outcome.reason).toBe(reason);
      if (op === "exit") expect(outcome.code).toBe(12);
      expect(inbox.pending).toBe(0);
      expect(JSON.stringify(outcome)).not.toContain("private");
    });
  }
});

// spec: DMN-1767
test("a late account answer cannot release work and a current answer rechecks the local grant", async () => {
  const controller = new AbortController();
  const identity = Promise.withResolvers<unknown>();
  const login = "local@example.invalid";
  let grants = 0,
    sends = 0;
  let allowed = false;
  const check = admission(
    "codex",
    {
      login,
      command: ["unused"],
      cwd: "/test",
      env: {},
      access: "full",
      authorize() {
        grants++;
        if (!allowed) throw new Error("The local grant was withdrawn.");
      },
    },
    () => identity.promise,
  );
  const started = check(() => ++sends, controller.signal).catch((error: unknown) => error);
  controller.abort();
  expect(await started).toMatchObject({ code: "conflict" });
  identity.resolve({ email: login });
  await identity.promise;
  expect(grants).toBe(0);
  await expect(check(() => ++sends)).rejects.toThrow(/withdrawn/);
  expect(sends).toBe(0);
  allowed = true;
  expect(await check(() => ++sends)).toBe(1);
  expect(grants).toBe(2);
});

// spec: DMN-1730, DMN-1790
test("closing the native pipe retires children that hold its output open after the agent exits", async () => {
  for (const reason of ["closed", "exit"] as const) {
    await withPipe(async (channel, inbox, cwd) => {
      channel.send({ op: "child" });
      expect(await inbox.next()).toEqual({ child: "ready" });
      if (reason === "exit") channel.send({ op: "exit" });
      const outcome = await (reason === "closed" ? channel.close() : channel.closed);
      expect(outcome.reason).toBe(reason);
      expect(existsSync(join(cwd, "outlived-session"))).toBe(false);
    });
  }
}, 15000);

// spec: DMN-1790
test("the output deadline cancels a held read and releases its stream once", async () => {
  let cancelled = 0;
  const stream = new ReadableStream<Uint8Array>({
    cancel: () => {
      cancelled++;
    },
  });
  const stop = new AbortController();
  const outcome = readFrames(
    stream,
    512,
    () => {
      throw new Error("An empty pipe cannot deliver a frame.");
    },
    stop.signal,
  );
  expect(stream.locked).toBe(true);
  stop.abort();
  expect(await outcome).toBe("io");
  expect(cancelled).toBe(1);
  expect(stream.locked).toBe(false);
});
