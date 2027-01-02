/** Cold thread starts while the real user host is still loading its model declarations (DMN-1690). */

import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AvailableModels, ThreadList } from "@omfp/protocol";
import { RawSocket, resultOf, type TestDaemon, testDaemon, testDaemonPaths, within } from "../kernel/support.ts";

// spec: DMN-1690, DMN-222
test("cold window calls wait for user init without blocking a cold call from init itself", async () => {
  const paths = testDaemonPaths();
  const offline = process.env.PI_OFFLINE;
  const arrived = Promise.withResolvers<{ threadId: string; levels: string[] }>();
  const released = Promise.withResolvers<void>();
  const gate = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      arrived.resolve(await request.json());
      await released.promise;
      return new Response(null, { status: 204 });
    },
  });
  let daemon: TestDaemon | undefined;
  let socket: RawSocket | undefined;
  try {
    process.env.PI_OFFLINE = "1";
    const configDir = join(paths.dir, "config");
    const userInit = join(configDir, "init.ts");
    const provider = "late-local";
    const model = { id: "late-model", name: "Late Model" };
    const definition = { baseUrl: new URL("/v1", gate.url).href, models: [model] };
    mkdirSync(configDir);
    writeFileSync(
      userInit,
      `export default {
        inject: ["auth"],
        async apply(ctx) {
          const { workspaces } = await ctx.call("workspaces.list", {});
          const params = { workspace: { id: workspaces[0].id }, tools: [] };
          const target = await ctx.call("threads.create", params);
          const probe = await ctx.call("threads.create", params);
          const { levels } = await ctx.call("thread.thinking_levels", { threadId: probe.id });
          const gate = await fetch(${JSON.stringify(gate.url.href)}, {
            method: "POST",
            body: JSON.stringify({ threadId: target.id, levels }),
          });
          if (!gate.ok) throw new Error("startup gate failed");
          ctx.models.defineProvider(${JSON.stringify(provider)}, ${JSON.stringify(definition)});
        },
      };`,
    );
    daemon = await testDaemon(
      {
        configDir,
        userInit,
        threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
        model: { faux: fileURLToPath(new URL("./faux-thinking.ts", import.meta.url)) },
        timing: { deadlineMs: 15_000, heartbeatMs: 500, maxRestarts: 3, restartWindowMs: 60_000 },
      },
      paths,
    );
    socket = await RawSocket.ready(daemon.daemon);
    const { threadId, levels } = await within("the cold call from user init", arrived.promise, () => "", 10_000);
    expect(levels).toContain("high");

    const id = "window-cold-start";
    socket.send({ type: "request", id, method: "thread.thinking_levels", params: { threadId } });
    // The following RPC dispatches after the cold call has entered the kernel, but need not wait for its response.
    const { threads } = resultOf(await socket.request("threads.list", {})) as ThreadList;
    expect(threads.find((thread) => thread.id === threadId)?.process.state).toBe("stopped");
    expect(socket.frames.some((frame) => frame.type === "response" && frame.id === id)).toBe(false);

    // A login asked for now can be cancelled before it runs, too.
    socket.send({ type: "request", id: "cold-login", method: "auth.login", params: { providerId: "google" } });
    expect(resultOf(await socket.request("auth.login_cancel", {}))).toEqual({ providerId: "google" });

    released.resolve();
    const login = await socket.next("the login", (frame) => frame.type === "response" && frame.id === "cold-login");
    expect(login).toMatchObject({ error: { code: "conflict", message: "the login to google was cancelled" } });
    const reply = await socket.next("the window's cold call", (frame) => frame.type === "response" && frame.id === id);
    if (reply.type !== "response") throw new Error("expected a response to the cold call");
    expect(resultOf(reply)).toMatchObject({ levels: expect.arrayContaining(["high"]) });
    const available = resultOf(await socket.request("thread.models", { threadId })) as AvailableModels;
    expect(available.models).toContainEqual({ ...model, provider });
  } finally {
    released.resolve();
    socket?.close();
    try {
      await daemon?.stop();
    } finally {
      await gate.stop(true);
      if (offline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = offline;
      rmSync(paths.dir, { recursive: true, force: true });
    }
  }
}, 30_000);
