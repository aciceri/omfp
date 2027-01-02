/** Two user init files importing a single workspace from each other (PRT-633, UI-1726). */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type HelloResult,
  PROTOCOL_VERSION,
  type RemoteWorkspaceIndex,
  type Settings,
  type WorkspaceList,
} from "@omfp/protocol";
import { registerRemote } from "../../src/workspace/remote-workspaces.ts";
import { RawSocket, removeDir, resultOf, testDaemon, testDaemonPaths, within } from "./support.ts";

async function start() {
  const paths = testDaemonPaths();
  const userInit = join(paths.dir, "init.ts");
  writeFileSync(userInit, "export default () => {}");
  const test = await testDaemon(
    { userInit, workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url) },
    paths,
  );
  const socket = await RawSocket.ready(test.daemon);
  const { workspaces } = resultOf(await socket.request("workspaces.list", {})) as WorkspaceList;
  for (const { id, name } of workspaces) {
    resultOf(await socket.request("threads.create", { workspace: { id }, title: `${name} only` }));
  }
  return {
    test,
    socket,
    userInit,
    workspaces,
    async stop() {
      socket.close();
      await test.stop();
      removeDir(test);
    },
  };
}
type Side = Awaited<ReturnType<typeof start>>;
async function follow(local: Side, peer: Side, name: string, token = peer.test.daemon.token) {
  const origin = new URL(peer.test.daemon.url.replace(/^ws/, "http")).origin;
  const tokenFile = join(local.test.dir, "peer-token");
  writeFileSync(tokenFile, token);
  writeFileSync(
    local.userInit,
    `export default ctx=>{ctx.workspaces.remote("${name}",${JSON.stringify({ machine: "peer", origin, tokenFile })});}`,
  );
  resultOf(await local.socket.request("workspaces.reload_init", {}));
  const settings = resultOf(await local.socket.request("settings.get", {})) as Settings;
  expect(settings.error).toBeNull();
  const [method] = settings.remoteIndexes ?? [];
  if (!method) throw new Error("Missing remote import");
  return async (online: boolean, reason?: RemoteWorkspaceIndex["reason"]) => {
    const read = async () => {
      for (;;) {
        const index = resultOf(await local.socket.request("user.call", { method, params: {} })) as RemoteWorkspaceIndex;
        if (index.online === online && index.reason === reason) return index;
      }
    };
    return within("remote workspace", read());
  };
}

// spec: PRT-634, PRT-001, PRT-002
test("only a local hello opens the native peer connection; relay follows configuration and peer lifetime", async () => {
  const local = await start();
  const peer = await start();
  try {
    const row = await (await follow(local, peer, "alpha"))(true);
    const settings = resultOf(await local.socket.request("settings.get", {})) as Settings;
    const prefix = `/api/peers/${settings.remoteIndexes?.[0]}`;
    const url = new URL(prefix, local.test.daemon.url).href;
    const { token } = local.test.daemon;
    await expect(RawSocket.open(url, { Origin: "https://other.invalid" })).rejects.toThrow();
    const wrong = await RawSocket.open(url);
    const hello = { token, client: "test", protocol: PROTOCOL_VERSION, imageUrls: true, secretInput: true };
    expect((await wrong.request("system.hello", { ...hello, token: peer.test.daemon.token })).ok).toBe(false);
    expect((await within("unauthorized", wrong.closed)).code).toBe(4401);
    const bridge = await RawSocket.open(url);
    const bases = resultOf(await bridge.request("system.hello", hello)) as HelloResult;
    expect(bases.widgetBase).toStartWith(`${prefix}/widgets/`);
    expect(bases.fileBase).toStartWith(`${prefix}/files/`);
    expect(resultOf(await bridge.request("workspaces.list", {}))).toEqual(
      resultOf(await peer.socket.request("workspaces.list", {})),
    );
    resultOf(await bridge.request("subscribe", { topic: "index" }));
    resultOf(await peer.socket.request("threads.create", { workspace: { id: row.workspaceId }, title: "live update" }));
    await bridge.next("peer event", (frame) => frame.type === "event" && JSON.stringify(frame).includes("live update"));
    // The peer knows what the window behind the bridge can do (PRT-642).
    resultOf(await bridge.request("widgets.report", { widgets: [] }));
    const login = bridge.request("auth.login", { providerId: "google" });
    const asked = await bridge.next("the key's input", (frame) => frame.type === "window_request");
    expect(asked).toMatchObject({ request: { kind: "login_input", secret: true } });
    resultOf(await bridge.request("auth.login_cancel", {}));
    expect((await login).ok).toBe(false);
    expect(JSON.stringify(bridge.frames)).not.toContain(peer.test.daemon.token);
    const path = join(peer.test.dir, "alpha", "sample.txt");
    writeFileSync(path, "testing");
    const file = `http://127.0.0.1:${local.test.daemon.port}${bases.fileBase}/${row.workspaceId}/${path}`;
    const response = await fetch(file, { headers: { range: "bytes=1-3" } });
    expect(response.status).toBe(206);
    expect(await response.text()).toBe("est");
    expect(response.headers.get("content-security-policy")).toBe("sandbox");
    expect((await fetch(file, { method: "HEAD" })).status).toBe(200);
    writeFileSync(local.userInit, "export default () => {}");
    resultOf(await local.socket.request("workspaces.reload_init", {}));
    await within("removed peer", bridge.closed);
    await expect(RawSocket.open(url)).rejects.toThrow();
    expect((await fetch(file)).status).toBe(404);
    await (await follow(local, peer, "alpha"))(true);
    const reopened = await RawSocket.ready({ ...local.test.daemon, url });
    await peer.test.stop();
    await within("lost peer", reopened.closed);
  } finally {
    await local.stop();
    await peer.stop();
  }
}, 15000);

// spec: PRT-634
test("peer HTTP is a capability route, not a general proxy or credential forwarder", async () => {
  const local = await start();
  const requests: Request[] = [];
  const peer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/api/ws") return new Response(null, { status: 503 });
      requests.push(request);
      if (request.url.endsWith("redirect"))
        return new Response(null, { status: 302, headers: { location: "/not-a-capability" } });
      return new Response("widget", { headers: { "set-cookie": "peer=value", "x-omfp-offline-module": "1" } });
    },
  });
  try {
    const tokenFile = join(local.test.dir, "peer-token");
    writeFileSync(tokenFile, "peer");
    const origin = peer.url.origin;
    writeFileSync(
      local.userInit,
      `export default ctx=>ctx.workspaces.remote("docs",${JSON.stringify({ machine: "build", origin, tokenFile })});`,
    );
    resultOf(await local.socket.request("workspaces.reload_init", {}));
    const settings = resultOf(await local.socket.request("settings.get", {})) as Settings;
    const base = `http://127.0.0.1:${local.test.daemon.port}/api/peers/${settings.remoteIndexes?.[0]}`;
    const path = `/widgets/${"k".repeat(32)}/module.js?v=1`;
    const result = await fetch(base + path, { headers: { authorization: "Bearer local", cookie: "local=true" } });
    expect(await result.text()).toBe("widget");
    expect(result.headers.get("set-cookie")).toBeNull();
    expect(result.headers.get("x-omfp-offline-module")).toBe("1");
    expect(requests[0]?.url).toBe(origin + path);
    expect(requests[0]?.headers.has("authorization")).toBe(false);
    expect(requests[0]?.headers.has("cookie")).toBe(false);
    expect((await fetch(base + path, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${base}/widgets/short/module.js`)).status).toBe(404);
    expect((await fetch(`${base}/api/ws`)).status).toBe(404);
    expect((await fetch(base + path.replace("module.js?v=1", "redirect"))).status).toBe(502);
    expect(requests).toHaveLength(2);
  } finally {
    await local.stop();
    await peer.stop(true);
  }
}, 15000);

// spec: PRT-635
test("the imported list marks archived threads and follows restores", async () => {
  const local = await start();
  const peer = await start();
  try {
    const read = await follow(local, peer, "alpha");
    const id = (await read(true)).threads[0]?.id;
    if (!id) throw new Error("Missing imported thread");
    resultOf(await peer.socket.request("threads.archive", { threadId: id }));
    await within(
      "archive in import",
      (async () => {
        while ((await read(true)).threads[0]?.archivedAt == null) {}
      })(),
    );
    resultOf(await peer.socket.request("threads.unarchive", { threadId: id }));
    await within(
      "restore in import",
      (async () => {
        while ((await read(true)).threads[0]?.archivedAt != null) {}
      })(),
    );
    expect((await read(true)).threads.map((t) => t.id)).toEqual([id]);
  } finally {
    await local.stop();
    await peer.stop();
  }
}, 15000);

// spec: PRT-633, UI-1726, UI-1205
test("reciprocal imports expose one native workspace each, not paths, credentials or other imports", async () => {
  const a = await start();
  let b: Side | undefined;
  try {
    b = await start();
    resultOf(
      await b.socket.request("threads.create", {
        workspace: { id: b.workspaces.find((w) => w.name === "alpha")?.id },
        title: "hidden",
        ephemeral: true,
      }),
    );
    const list = async (side: Side) => resultOf(await side.socket.request("workspaces.list", {})) as WorkspaceList;
    const beforeA = await list(a);
    const beforeB = await list(b);
    const first = await follow(a, b, "alpha");
    const second = await follow(b, a, "beta");
    const row = await first(true);
    expect(row.workspaceId).toBe(b.workspaces.find((w) => w.name === "alpha")?.id);
    expect(row.threads.map((t) => t.title)).toEqual(["alpha only"]);
    expect((await second(true)).threads.map((t) => t.title)).toEqual(["beta only"]);
    expect(JSON.stringify(row)).not.toContain(b.test.daemon.token);
    expect(JSON.stringify(row)).not.toContain(b.test.dir);
    expect(await list(a)).toEqual(beforeA);
    expect(await list(b)).toEqual(beforeB);
    resultOf(await a.socket.request("subscribe", { topic: "index" }));
    resultOf(await a.socket.request("workspaces.reload_init", {}));
    for (const frame of a.socket.frames) {
      if (frame.type === "event" && "kind" in frame.event && frame.event.kind === "settings_changed")
        expect(frame.event.settings.remoteIndexes).toHaveLength(1);
    }
    expect(await first(true)).toEqual(row);
    await b.stop();
    b = undefined;
    expect(await first(false)).toEqual({ ...row, online: false });
  } finally {
    await a.stop();
    await b?.stop();
  }
}, 15000);

// spec: PRT-633, UI-1726
test("a missing peer workspace and rejected credentials have distinct safe reasons", async () => {
  const local = await start();
  try {
    const missing = await follow(local, local, "absent");
    expect((await missing(false, "workspace_not_found")).threads).toEqual([]);
    const denied = await follow(local, local, "alpha", "bad-token");
    expect(JSON.stringify(await denied(false, "unauthorized"))).not.toContain("bad-token");
  } finally {
    await local.stop();
  }
}, 15000);

// spec: PRT-633
test("dry runs validate the declaration without reading the token or connecting", () => {
  const config = { machine: "build", origin: "https://build.example.org", tokenFile: "/missing" };
  expect(registerRemote(undefined, "docs", config)).toBeUndefined();
  expect(() => registerRemote(undefined, "docs", { ...config, tokenFile: "relative" })).toThrow("absolute");
  expect(() => registerRemote(undefined, "docs", { ...config, origin: "http://build.example.org" })).toThrow("HTTPS");
});

// spec: PRT-633
test("remote imports require HTTPS outside loopback and an absolute token path", async () => {
  const local = await start();
  try {
    for (const [origin, tokenFile, error] of [
      ["http://127.0.0.1.example.org", "/missing", "HTTPS"],
      ["http://build.example.org", "/missing", "HTTPS"],
      ["http://127.0.0.2", "relative", "absolute"],
      ["http://[::1]", "relative", "absolute"],
      ["http://localhost", "relative", "absolute"],
      ["https://build.example.org", "relative", "absolute"],
    ] as const) {
      writeFileSync(
        local.userInit,
        `export default ctx=>ctx.workspaces.remote("docs",${JSON.stringify({ machine: "build", origin, tokenFile })});`,
      );
      resultOf(await local.socket.request("workspaces.reload_init", {}));
      const settings = resultOf(await local.socket.request("settings.get", {})) as Settings;
      expect(settings.error).toContain(error);
      expect(settings.remoteIndexes).toBeUndefined();
    }
  } finally {
    await local.stop();
  }
}, 15000);
