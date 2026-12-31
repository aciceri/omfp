/** Exercise the real loopback transport with no daemon session or provider credential (DMN-1752). */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channel, exchange, route } from "../../src/peer/channel.ts";
import type { Send } from "../../src/peer/enrollment.ts";
import { Command, Reply, RequestBody } from "../../src/peer/protocol.ts";

const token = "e".repeat(64);
const common = {
  workspace: "/project",
  profile: "home",
  kind: "claude",
  account: "own",
  project: "queue",
  token,
} as const;
const ticket = { run: "r", thread: "worker", task: "queue", attempt: 1 };
const send = Command({ action: "send", ticket, grant: "b".repeat(64), until: 1234, text: "private prompt" });
const options = { headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, method: "POST" };

// spec: DMN-1752
test("only an enrolled direction receives a parsed assignment and no provider session data crosses back", async () => {
  const root = mkdtempSync(join(tmpdir(), "peer-"));
  const file = join(root, "peers.json");
  writeFileSync(file, JSON.stringify({ version: 1, imports: [], exports: [{ ...common, source: "work" }] }), {
    mode: 0o600,
  });
  const calls: Command[] = [];
  const handle = channel(root, (_r, cmd) => {
    calls.push(cmd);
    return { kind: "working" };
  });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => handle(req, "") });
  try {
    const origin = server.url.origin;
    const peer: Send = { ...common, origin, node: "home" };
    const result = await exchange(peer, "work", send);
    expect(result.kind).toBe("working");
    expect(calls).toEqual([send]);
    expect(Object.isFrozen(calls[0])).toBe(true);
    for (const [scope, key] of [
      ["work", "d".repeat(64)],
      ["other", token],
    ] as const) {
      await expect(exchange({ ...peer, token: key }, scope, send)).rejects.toThrow();
    }
    const input = { version: 1, id: "123", source: "work", project: "queue", command: send };
    for (const bad of [
      { ...input, project: "other" },
      { ...input, version: 2 },
      { ...input, command: { ...send, profile: "other" } },
      { ...input, command: { ...send, grant: undefined } },
      { ...input, command: { ...send, text: "a".repeat(1_100_000) } },
    ]) {
      const res = await fetch(origin + route, { ...options, body: JSON.stringify(bad) });
      expect(res.ok).toBe(false);
      expect(await res.text()).not.toContain("private");
    }
    const res = await fetch(origin + route, {
      ...options,
      headers: { ...options.headers, origin },
      body: JSON.stringify(input),
    });
    expect(res.ok).toBe(false);
    expect(calls).toEqual([send]);
    expect(() => Reply({ kind: "working", sessionId: "provider" })).toThrow();
    expect(() => RequestBody({ ...input, command: { action: "stop", ticket: { run: "r" } } })).toThrow();
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});
// spec: DMN-1752
test("redirects, wrong response IDs and malformed answers are ambiguous, never a successful dispatch", async () => {
  let contacts = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      contacts++;
      if (contacts === 1) return Response.redirect(new URL("/other", req.url).href);
      if (contacts === 2)
        return Response.json({ version: 1, id: "different", reply: { kind: "done", text: "irrelevant" } });
      return new Response("not JSON");
    },
  });
  try {
    const peer: Send = { ...common, node: "home", origin: server.url.origin };
    for (const n of [1, 2, 3]) {
      await expect(exchange(peer, "work", send)).rejects.toThrow(/outcome|confirmed/);
      expect(contacts).toBe(n);
    }
  } finally {
    server.stop(true);
  }
});
