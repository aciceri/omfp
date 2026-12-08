/** Dedicated Claude credential cache: no browser startup or exported storage API (DMN-1608). */
import { expect, test } from "bun:test";
import { chmod, lstat, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resultOf } from "../../../daemon/test/kernel/support.ts";
import { createClaudeSessionStore } from "../../src/live/claude-session.ts";
import { FlavorDaemon } from "./daemon.ts";

// spec: DMN-1608
test("durable cookies survive reload only in a private file and expire", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omfp-claude-test-"));
  try {
    let now = 100;
    const store = createClaudeSessionStore(dir, () => now);
    expect(await store.read()).toBeUndefined();
    const session = { cookie: "sessionKeyV3=fixture-value", expiresAt: 200 };
    await store.save(session);
    const file = join(dir, "claude-session", "session.json");
    expect((await lstat(file)).mode & 0o777).toBe(0o600);
    expect((await lstat(join(dir, "claude-session"))).mode & 0o777).toBe(0o700);
    expect(await createClaudeSessionStore(dir, () => now).read()).toEqual(session);
    await chmod(file, 0o644);
    await expect(createClaudeSessionStore(dir, () => now).read()).rejects.toThrow("private");
    await chmod(file, 0o600);
    now = 200;
    expect(await createClaudeSessionStore(dir, () => now).read()).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// spec: DMN-1608
test("session-only cookies stay in memory and malformed or unrelated cookies are refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omfp-claude-test-"));
  try {
    const store = createClaudeSessionStore(dir);
    const session = { cookie: "sessionKey=fixture", expiresAt: 0 };
    await store.save(session);
    expect(await store.read()).toEqual(session);
    expect(await createClaudeSessionStore(dir).read()).toBeUndefined();
    await expect(store.save({ ...session, cookie: "cf_clearance=fixture" })).rejects.toThrow("Invalid Claude session");
    await expect(store.save({ ...session, cookie: "sessionKey=fixture\r\nX-Foo: bar" })).rejects.toThrow(
      "Invalid Claude session",
    );
    const profile = join(dir, "claude-session");
    await rm(profile, { recursive: true, force: true });
    await symlink(dir, profile);
    await expect(createClaudeSessionStore(dir).read()).rejects.toThrow("private");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// spec: DMN-1608, DMN-1610
test("starting voice without a cached session asks for login without spawning the configured browser", async () => {
  const daemon = await FlavorDaemon.start(`
    import { livePlugin } from "@omfp/flavor";
    export default (ctx) => ctx.plugin(livePlugin, { claude: {
      binary: "/no-browser-in-this-test",
      orgId: "00000000-0000-0000-0000-000000000001",
      chatId: "00000000-0000-0000-0000-000000000002"
    } });`);
  try {
    const { socket } = daemon;
    const { id } = resultOf(await socket.request("threads.create", { workspace: { id: daemon.workspaceId } })) as {
      id: string;
    };
    const response = await socket.request("user.call", { method: "live.claude.connect", params: { threadId: id } });
    expect(response).toMatchObject({ ok: false, error: { code: "omp_error" } });
    expect(JSON.stringify(response)).toContain("Run :claude-login");
  } finally {
    await daemon.stop();
  }
});
