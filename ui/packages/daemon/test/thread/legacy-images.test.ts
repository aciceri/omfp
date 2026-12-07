// Resume a synthetic omp JSONL transcript and inspect the next request through pi's faux provider (DMN-1479).

import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall, type ImageContent, type TextContent } from "@earendil-works/pi-ai";
import { bindThreadSession, createThreadSession } from "../../src/pi/session.ts";
import { Endpoint } from "../../src/rpc.ts";
import { AgentTelemetry } from "../../src/telemetry/agent.ts";
import { PiSandbox } from "./support.ts";

const SCRIPT = fileURLToPath(new URL("../fixtures/faux-legacy-images.ts", import.meta.url));
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC";
const BYTES = Buffer.from(PNG, "base64");
const HASH = new Bun.SHA256().update(BYTES).digest("hex");
const REF = `blob:sha256:${HASH}`;
const PROMPT = { type: "text", text: "Read the image." };
const TEXT = { type: "text", text: "Result:" };
const IMAGE: ImageContent = { type: "image", mimeType: "image/png", data: PNG };

async function resume(
  ref: string,
  replacement: ImageContent | TextContent,
  blob?: { dir: string; bytes: Buffer },
): Promise<void> {
  const sandbox = new PiSandbox();
  try {
    const init = sandbox.init(SCRIPT);
    init.tools = ["read"];
    init.compaction.enabled = false;
    init.retry.enabled = false;
    if (blob !== undefined) {
      const dir = join(sandbox.root, "omp-profile", blob.dir, "blobs");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, HASH), blob.bytes);
    }

    const timestamp = "2024-01-01T00:00:00.000Z";
    const toolCallId = "call_image";
    const assistant = fauxAssistantMessage([fauxToolCall("read", { path: "image.png" }, { id: toolCallId })], {
      stopReason: "toolUse",
      timestamp: 2,
    });
    const entries = [
      { type: "session", version: 3, id: "legacy", timestamp, cwd: init.cwd },
      ...[
        { role: "user", timestamp: 1, content: [PROMPT, { ...IMAGE, data: ref }] },
        { ...assistant, provider: "faux", model: "faux-1" },
        {
          role: "toolResult",
          timestamp: 3,
          toolCallId,
          toolName: "read",
          isError: false,
          content: [TEXT, { ...IMAGE, data: ref }, IMAGE],
        },
      ].map((message, index) => ({
        type: "message",
        id: `entry-${index}`,
        parentId: index === 0 ? null : `entry-${index - 1}`,
        timestamp,
        message,
      })),
      { type: "thinking_level_change", id: "thinking", parentId: "entry-2", timestamp, thinkingLevel: "off" },
    ];
    const transcript = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
    mkdirSync(init.sessionDir);
    const file = join(init.sessionDir, "legacy.jsonl");
    writeFileSync(file, transcript);
    const { session, ready } = await createThreadSession(
      {
        init,
        endpoint: new Endpoint({ postMessage: () => undefined }),
        emit: () => undefined,
        callKernel: () => Promise.reject(new Error("no kernel.call here")),
        session: () => {
          throw new Error("no session hook needed");
        },
        telemetry: new AgentTelemetry(
          init,
          () => undefined,
          () => [],
        ),
      },
      [],
    );
    try {
      expect(ready.resumed).toBe(true);
      expect(ready.sessionFile).toBe(file);
      expect(readFileSync(file, "utf8")).toBe(transcript);
      await bindThreadSession(session, (error) => {
        throw new Error(error.error);
      });
      await session.prompt("Can you still answer?");
      const reply = session.messages.at(-1);
      expect(reply).toMatchObject({ role: "assistant", stopReason: "stop" });
      const block = reply?.role === "assistant" ? reply.content[0] : undefined;
      const seen: unknown = block?.type === "text" ? JSON.parse(block.text) : undefined;
      expect(seen).toEqual([
        [PROMPT, replacement],
        [TEXT, replacement, IMAGE],
      ]);
      // Pi appends the new turn, but the original transcript must remain byte-for-byte unchanged.
      expect(readFileSync(file, "utf8").slice(0, transcript.length)).toBe(transcript);
    } finally {
      session.dispose();
    }
  } finally {
    sandbox.dispose();
  }
}

// spec: DMN-1479
test.each(["agent", "xdg/data/omp"])("resuming restores inline bytes from the legacy %s store", async (dir) => {
  await resume(REF, IMAGE, { dir, bytes: BYTES });
});

// spec: DMN-1479
test.each([
  { name: "missing", ref: REF },
  { name: "corrupt", ref: REF, blob: { dir: "agent", bytes: Buffer.from("incorrect bytes") } },
  { name: "malformed", ref: "blob:sha256:../outside", note: "malformed blob reference" },
])("a $name image is replaced without blocking the next turn", async ({ ref, blob, note }) => {
  await resume(ref, { type: "text", text: `[image unavailable: ${note ?? ref}]` }, blob);
});
