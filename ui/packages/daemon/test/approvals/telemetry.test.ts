// Approvals as spans (DMN-1267): a real thread host on the scripted bash model, telemetry on, exporting to an
// in-process collector; each tool call's approval records the mode, whether the user was asked, and the decision.

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerFrame } from "@omfp/protocol";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon } from "../kernel/support.ts";
import { Collector } from "../telemetry/collector.ts";

const SCRIPT = fileURLToPath(new URL("./faux-bash.ts", import.meta.url));

let daemon: TestDaemon | undefined;
let collector: Collector | undefined;
let config: string | undefined;

afterEach(async () => {
  await daemon?.stop();
  if (daemon !== undefined) removeDir(daemon);
  collector?.stop();
  if (config !== undefined) rmSync(config, { recursive: true, force: true });
});

// spec: DMN-1267
test("each approval is a span under its call: the mode, whether the user was asked, the decision", async () => {
  collector = new Collector();
  config = mkdtempSync(join(tmpdir(), "omfp-approvals-telemetry-"));
  const userInit = join(config, "init.ts");
  writeFileSync(
    userInit,
    `export default (ctx) => { ctx.settings({ telemetry: { endpoint: ${JSON.stringify(collector.endpoint)}, protocol: "http/json", signals: ["traces"] } }); };`,
  );
  daemon = await testDaemon({
    model: { faux: SCRIPT },
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    timing: { deadlineMs: 15_000, heartbeatMs: 500, maxRestarts: 3, restartWindowMs: 60_000 },
    userInit,
  });
  const socket = await RawSocket.ready(daemon.daemon);
  resultOf(await socket.request("settings.get", {}));
  const index = resultOf(await socket.request("subscribe", { topic: "index" })) as {
    state: { workspaces: { id: string; path: string }[] };
  };
  const workspace = index.state.workspaces.find(({ path }) => path === daemon?.workspaces[0]);
  const { id: threadId } = resultOf(await socket.request("threads.create", { workspace: { id: workspace?.id } })) as {
    id: string;
  };
  resultOf(await socket.request("subscribe", { topic: `thread/${threadId}` }));
  const setMode = (mode: string) => {
    const db = new Database(join(daemon?.dataDir ?? "", "omfp.sqlite"));
    db.query("INSERT OR REPLACE INTO thread_approvals (thread_id, mode) VALUES (?, ?)").run(threadId, mode);
    db.close();
  };
  const after = (from: number, match: (event: { kind: string; [key: string]: unknown }) => boolean) =>
    socket.next("the thread event", (frame: ServerFrame) => {
      if (frame.type !== "event" || frame.topic !== `thread/${threadId}`) return false;
      return socket.frames.indexOf(frame) >= from && match(frame.event as { kind: string });
    });
  const run = async (command: string, response?: unknown) => {
    const from = socket.frames.length;
    resultOf(await socket.request("thread.prompt", { threadId, text: command }));
    if (response !== undefined) {
      const asked = (await after(from, (event) => event.kind === "interaction")) as ServerFrame & {
        event: { request: { id: string } };
      };
      resultOf(
        await socket.request("interaction.respond", { threadId, interactionId: asked.event.request.id, response }),
      );
    }
    await after(from, (event) => event.kind === "pi" && (event.event as { type: string }).type === "agent_settled");
  };
  setMode("always-ask-cached");
  await run("echo one", { value: "Allow bash for this session" });
  await run("echo two");
  setMode("write");
  await run("echo no", { confirmed: false });
  await run("echo yes", { confirmed: true });
  socket.close();
  await daemon.stop();

  const spans = collector.spans;
  const approvals = spans.filter((span) => span.name === "approval");
  expect(
    approvals.map((span) => [
      span.attributes["omfp.approval.mode"],
      span.attributes["omfp.approval.asked"],
      span.attributes["omfp.approval.decision"],
    ]),
  ).toEqual([
    ["always-ask-cached", true, "allow"],
    ["always-ask-cached", false, "allow"],
    ["write", true, "deny"],
    ["write", true, "allow"],
  ]);
  const calls = spans.filter((span) => span.name === "execute_tool bash");
  expect(calls.map((span) => span.attributes["omfp.approval.decision"])).toEqual(["allow", "allow", "deny", "allow"]);
  for (const [index, approval] of approvals.entries()) expect(approval.parentSpanId).toBe(calls[index]?.spanId ?? "");
});
