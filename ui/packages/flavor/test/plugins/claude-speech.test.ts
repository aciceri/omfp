/** Exercise the workspace tool and the user host's speech event filter without a browser (DMN-1606). */
import { expect, test } from "bun:test";
import { resultOf } from "../../../daemon/test/kernel/support.ts";
import { claudeSpeechEvent } from "../../src/live/claude-call.ts";
import { FlavorDaemon } from "./daemon.ts";

// spec: DMN-1606, DMN-1611
test("one user-level Claude voice config installs the speech tool and prompt in every workspace", async () => {
  const daemon = await FlavorDaemon.start(`
    import flavor from "@omfp/flavor";
    export default (ctx) => ctx.plugin(flavor, {
      layout: false, keys: false, settings: false, widgets: false, fileViewers: false,
      web: false, git: false, github: false, readers: false, activity: false, longTasks: false, predict: false,
      live: { claude: { binary: "/no-browser-in-this-test", orgId: "00000000-0000-0000-0000-000000000001", chatId: "00000000-0000-0000-0000-000000000002" } }
    });`);
  try {
    const { socket } = daemon;
    const { workspaces } = resultOf(await socket.request("workspaces.list", {})) as { workspaces: { id: string }[] };
    expect(workspaces).toHaveLength(2);
    for (const workspace of workspaces) {
      const testThread = await socket.request("threads.create", {
        workspace: { id: workspace.id },
        tools: ["speak_live"],
      });
      expect(resultOf(testThread)).toMatchObject({ tools: ["speak_live"] });
    }
    const { id } = resultOf(await socket.request("threads.create", { workspace: { id: daemon.workspaceId } })) as {
      id: string;
    };
    resultOf(await socket.request("subscribe", { topic: `thread/${id}` }));
    resultOf(await socket.request("thread.prompt", { threadId: id, text: "call agents.context {}" }));
    const guidance = await socket.next(
      "voice guidance in agent context",
      (frame) => frame.type === "event" && JSON.stringify(frame).includes("may not be looking at the screen"),
    );
    expect(JSON.stringify(guidance)).toContain("short, natural, conversational sentences");
    expect(JSON.stringify(guidance)).toContain("make your first action a `speak_live` call with the answer itself");
    expect(JSON.stringify(guidance)).toContain("Speak at meaningful milestones");
    expect(JSON.stringify(guidance)).toContain("give a brief status update rather than going silent");
    await socket.next("agent settled", (frame) => JSON.stringify(frame).includes('"type":"agent_settled"'));
    const tool = { toolCallId: "call_speech", name: "speak_live", args: { text: "Checking the tests." } };
    resultOf(await socket.request("thread.prompt", { threadId: id, text: `call tools.run ${JSON.stringify(tool)}` }));
    await socket.next(
      "speech requested",
      (frame) =>
        frame.type === "event" &&
        JSON.stringify(frame).includes("Speech requested for this thread's active voice panel."),
    );
    expect(JSON.stringify(socket.frames)).toContain("claudeLiveSpeech");
  } finally {
    await daemon.stop();
  }
});

// spec: DMN-1606
test("the live session reads only successful speak_live results, not raw tool arguments or other tools", () => {
  const speech = {
    type: "tool_execution_end",
    toolName: "speak_live",
    isError: false,
    result: { details: { claudeLiveSpeech: "Checking the tests." } },
  };
  expect(claudeSpeechEvent(speech)).toBe("Checking the tests.");
  expect(claudeSpeechEvent({ ...speech, type: "tool_execution_start" })).toBeUndefined();
  expect(claudeSpeechEvent({ ...speech, toolName: "read" })).toBeUndefined();
  expect(claudeSpeechEvent({ ...speech, isError: true })).toBeUndefined();
});
