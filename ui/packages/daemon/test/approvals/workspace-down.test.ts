// The workspace's `tool/before` hooks keep deciding while its host is down: the kernel asks the host itself (started
// again when needed) and denies when it cannot answer, never allowing a call because its registry copy is empty.

import { expect, test } from "bun:test";
import type { ServerFrame } from "@omfp/protocol";
import { RawSocket, removeDir, resultOf, testDaemon, within } from "../kernel/support.ts";

const GUARD = new URL("./guard-workspace-host.ts", import.meta.url);

// spec: DMN-955
test("a crashed workspace host does not lift its tool/before guard", async () => {
  const crashed = Promise.withResolvers<void>();
  const daemon = await testDaemon({
    workspaceHost: GUARD,
    timing: { deadlineMs: 2_000, heartbeatMs: 500, maxRestarts: 0, restartWindowMs: 60_000 },
    log: (line) => {
      if (line.includes("guard workspace host crashed")) crashed.resolve();
    },
  });
  const socket = await RawSocket.ready(daemon.daemon);
  try {
    const index = resultOf(await socket.request("subscribe", { topic: "index" })) as {
      state: { workspaces: { id: string }[] };
    };
    const workspaceId = index.state.workspaces[0]?.id ?? "";
    const { id: threadId } = resultOf(await socket.request("threads.create", { workspace: { id: workspaceId } })) as {
      id: string;
    };
    resultOf(await socket.request("subscribe", { topic: `thread/${threadId}` }));
    /** What `approvals.decide` answers the thread's agent for a bash `command`. */
    const decide = async (command: string) => {
      const from = socket.frames.length;
      const params = { threadId, tool: "bash", args: { command } };
      resultOf(
        await socket.request("thread.prompt", { threadId, text: `call approvals.decide ${JSON.stringify(params)}` }),
      );
      await socket.next("the agent's answer", (frame: ServerFrame) => {
        if (frame.type !== "event" || frame.topic !== `thread/${threadId}` || socket.frames.indexOf(frame) < from) {
          return false;
        }
        const event = frame.event as { kind: string; event?: { type: string } };
        return event.kind === "pi" && event.event?.type === "agent_settled";
      });
      const state = resultOf(await socket.request("thread.state", { threadId })) as {
        transcript: { message: { role: string; content: { text?: string }[] } }[];
      };
      const said = state.transcript.findLast((entry) => entry.message.role === "assistant")?.message.content[0]?.text;
      return JSON.parse(said ?? "null") as { decision: unknown };
    };
    expect((await decide("echo fine")).decision).toBe("allow");
    expect((await decide("danger")).decision).toBe("deny");

    resultOf(await socket.request("workspace.call", { workspaceId, method: "crash", params: {} }));
    await within("the workspace host to crash", crashed.promise);
    expect((await decide("danger")).decision).toBe("deny");
  } finally {
    socket.close();
    await daemon.stop();
    removeDir(daemon);
  }
});
