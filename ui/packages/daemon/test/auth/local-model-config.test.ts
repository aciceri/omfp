/** User-init models through the daemon and a real thread worker, using Pi's HTTP provider on loopback. */

import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AvailableModels, type ThreadSummary, threadTopic, type WorkspaceList } from "@omfp/protocol";
import { FakeLlm } from "../fake-llm/server.ts";
import { RawSocket, resultOf, type TestDaemon, testDaemon, testDaemonPaths } from "../kernel/support.ts";

/** Wait for the prompt's turn to settle, then reconstruct its reply from the wire deltas. */
async function promptReply(socket: RawSocket, threadId: string, text: string): Promise<string> {
  const topic = threadTopic(threadId);
  const start = socket.frames.length;
  expect(resultOf(await socket.request("thread.prompt", { threadId, text }))).toMatchObject({ agentInvoked: true });
  await socket.next("the prompt to settle", (frame) => {
    if (frame.type !== "event" || frame.topic !== topic || frame.event.kind !== "pi") return false;
    return frame.event.event.type === "agent_settled" && socket.frames.indexOf(frame) >= start;
  });
  return socket.frames
    .slice(start)
    .flatMap((frame) => {
      if (frame.type !== "event" || frame.topic !== topic || frame.event.kind !== "pi") return [];
      const event = frame.event.event;
      return event.type === "message_update" && event.assistantMessageEvent.type === "text_delta"
        ? [event.assistantMessageEvent.delta]
        : [];
    })
    .join("");
}

// spec: DMN-1690, DMN-1691
test("only user init supplies local models to the daemon catalog and real thread workers", async () => {
  const provider = "example-local";
  const workspaceProvider = "workspace-only";
  const defaultModel = { id: "example-default", name: "Example Default" };
  const firstModel = { id: "example/first", name: "Example First" };
  const nextModel = { id: "example/next", name: "Example Next" };
  const models = [defaultModel, firstModel, nextModel];
  await using llm = FakeLlm.start({
    model: firstModel.id,
    steps: [
      { when: { lastUserContains: "first prompt" }, reply: { text: "First reply from loopback." } },
      { when: { lastUserContains: "second prompt" }, reply: { text: "Second reply from loopback." } },
      { when: { lastUserContains: "after restart" }, reply: { text: "Reply from the restarted worker." } },
    ],
  });
  const paths = testDaemonPaths();
  const offline = process.env.PI_OFFLINE;
  let daemon: TestDaemon | undefined;
  let socket: RawSocket | undefined;
  try {
    process.env.PI_OFFLINE = "1";
    const configDir = join(paths.dir, "config");
    const userInit = join(configDir, "init.ts");
    mkdirSync(configDir);
    writeFileSync(
      userInit,
      `export default (ctx) => {
        ctx.models.defineProvider(${JSON.stringify(provider)}, ${JSON.stringify({ baseUrl: llm.baseUrl, models })});
        ctx.methods.define("probe.user_init_loaded", () => true);
      };`,
    );
    for (const workspace of paths.workspaces) {
      const dir = join(workspace, ".omfp");
      mkdirSync(dir);
      writeFileSync(
        join(dir, "init.ts"),
        `export default (ctx) => {
          try {
            ctx.models.defineProvider(${JSON.stringify(workspaceProvider)}, {
              baseUrl: ${JSON.stringify(llm.baseUrl)}, models: [{ id: "workspace-model" }],
            });
          } catch {
            // Whether the call throws or is ignored, the model must not register.
          }
          ctx.methods.define("probe.workspace_init_attempted", () => true);
        };`,
      );
    }
    // Set a distinct default so falling back during creation or after restart cannot pass.
    daemon = await testDaemon(
      {
        configDir,
        userInit,
        workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
        threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
        model: { provider, id: defaultModel.id },
        timing: { deadlineMs: 15_000, heartbeatMs: 500, maxRestarts: 3, restartWindowMs: 60_000 },
      },
      paths,
    );
    socket = await RawSocket.ready(daemon.daemon);
    const expected = models.map((model) => ({ ...model, provider }));
    const { workspaces } = resultOf(await socket.request("workspaces.list", {})) as WorkspaceList;
    const workspace = workspaces[0];
    if (workspace === undefined) throw new Error("no workspace");
    for (const method of ["probe.user_init_loaded", "probe.workspace_init_attempted"]) {
      expect(resultOf(await socket.request("workspace.call", { workspaceId: workspace.id, method }))).toBe(true);
    }
    const auth = resultOf(await socket.request("auth.models", {})) as AvailableModels;
    expect(auth.models.filter((model) => model.provider === provider)).toEqual(expected);
    expect(auth.models.some((model) => model.provider === workspaceProvider)).toBe(false);
    const thread = resultOf(
      await socket.request("threads.create", {
        workspace: { id: workspace.id },
        title: "Local model test",
        tools: [],
        model: `${provider}/${firstModel.id}`,
      }),
    ) as ThreadSummary;
    const threadId = thread.id;
    resultOf(await socket.request("subscribe", { topic: threadTopic(threadId) }));

    expect(await promptReply(socket, threadId, "first prompt")).toBe("First reply from loopback.");
    expect(llm.requests().map(({ model, stream }) => ({ model, stream }))).toEqual([
      { model: firstModel.id, stream: true },
    ]);
    const available = resultOf(await socket.request("thread.models", { threadId })) as AvailableModels;
    expect(available.models.filter((model) => model.provider === provider)).toEqual(expected);
    expect(available.models.some((model) => model.provider === workspaceProvider)).toBe(false);

    resultOf(await socket.request("thread.set_model", { threadId, provider, modelId: nextModel.id }));
    expect(await promptReply(socket, threadId, "second prompt")).toBe("Second reply from loopback.");
    expect(llm.requests().map(({ model }) => model)).toEqual([firstModel.id, nextModel.id]);

    resultOf(await socket.request("thread.restart", { threadId }));
    expect(await promptReply(socket, threadId, "after restart")).toBe("Reply from the restarted worker.");
    expect(llm.requests().map(({ model }) => model)).toEqual([firstModel.id, nextModel.id, nextModel.id]);
    expect(llm.failures()).toEqual([]);
    expect(llm.isExhaustedCleanly()).toBe(true);
  } finally {
    socket?.close();
    try {
      await daemon?.stop();
    } finally {
      if (offline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = offline;
      rmSync(paths.dir, { recursive: true, force: true });
    }
  }
}, 30_000);
