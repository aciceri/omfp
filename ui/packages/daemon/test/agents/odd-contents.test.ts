// A saved message keeps its content as it came (ARC-011): what the daemon reads of a transcript takes any of it.

import { afterEach, expect, test } from "bun:test";
import type { JsonValue, ThreadEvent } from "@omfp/core";
import { ODD_CONTENTS } from "../../../core/test/contents.ts";
import { lastAssistantText } from "../../src/features/agents/wait.ts";
import type { KernelContext } from "../../src/kernel/context.ts";
import { removeDir, type TestDaemon, testDaemon } from "../kernel/support.ts";

const daemons: TestDaemon[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) {
    await daemon.stop();
    removeDir(daemon);
  }
});

// spec: ARC-011
test("a transcript of odd contents is read by agents, and a wait on its thread answers", async () => {
  let k: KernelContext | undefined;
  daemons.push(
    await testDaemon({
      features: [
        {
          install(kernel) {
            k = kernel;
          },
        },
      ],
    }),
  );
  const workspaceId = k?.workspaces.list()[0]?.id ?? "";
  if (k === undefined) throw new Error("the daemon installed no feature");
  const reader = k.threads.create({ workspaceId, client: "test" });
  const thread = k.threads.create({ workspaceId, client: "test" });
  const shown = async (content: JsonValue, role: string) => {
    const messages = [{ role, content }] as JsonValue;
    thread.push({ kind: "history", session: { session_id: "s1", resumed: false }, messages } as unknown as ThreadEvent);
    const answer = (await k?.methods.call(
      "agents.read",
      { uri: `thread://${thread.id}` },
      { client: "test", connection: null, principal: { kind: "agent", threadId: reader.id } },
    )) as { text: string };
    return { text: answer.text, last: lastAssistantText(thread.state) };
  };
  for (const content of ODD_CONTENTS) {
    for (const role of ["user", "assistant", "custom"]) expect((await shown(content, role)).text).toContain(thread.id);
  }
  const mixed = await shown([{ type: "text", text: 5 }, null, { type: "text", text: " kept " }], "assistant");
  expect(mixed.text).toContain("[assistant] kept");
  expect(mixed.last).toBe("kept");
  expect((await shown("as it came", "assistant")).last).toBe("as it came");
  expect((await shown(5, "assistant")).last).toBe("");
});
