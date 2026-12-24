/**
 * Helpers of the thread host tests: a temporary pi environment, the `@omfp/core` decoder of every event the host may
 * send, and a summary of a reduced transcript.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentMessage, isObject, type ThreadEvent, type ThreadState } from "@omfp/core";
import { arrayOf, bool, type Decoder, record, str } from "../../../core/src/decode.ts";
import { sessionInfo } from "../../../core/src/event.ts";
import {
  agentMessage,
  autoRetryEndEvent,
  autoRetryStartEvent,
  availableSlashCommand,
  compactionEndEvent,
  compactionStartEvent,
  dialogRequest,
  extensionError,
  messageEvent,
  messageUpdateEvent,
  presentationRequest,
  queueUpdateEvent,
  toolExecutionEndEvent,
  toolExecutionStartEvent,
  toolExecutionUpdateEvent,
} from "../../../core/src/wire.ts";
import { Conversation } from "../../src/agent/conversation.ts";
import { asking } from "../../src/capability.ts";
import type { ThreadInit } from "../../src/contracts.ts";
import type { Host } from "../../src/supervisor.ts";
import { DEFAULT_MAX_DEPTH } from "../../src/workspace/settings.ts";

/** The decoder of each pi event type the host forwards. */
const PI_EVENTS: Record<string, Decoder<unknown>> = {
  agent_start: () => null,
  agent_settled: record<{ aborted: boolean }>({ aborted: bool }),
  message_start: messageEvent,
  message_update: messageUpdateEvent,
  message_end: messageEvent,
  tool_execution_start: toolExecutionStartEvent,
  tool_execution_update: toolExecutionUpdateEvent,
  tool_execution_end: toolExecutionEndEvent,
  queue_update: queueUpdateEvent,
  auto_retry_start: autoRetryStartEvent,
  auto_retry_end: autoRetryEndEvent,
  compaction_start: compactionStartEvent,
  compaction_end: compactionEndEvent,
};

/** Decodes `event` with the reducer's own decoders; throws when any part does not decode. */
/** The conversation with the agent of the thread host `host`, as the kernel has it. */
export const conversationWith = (host: Host) =>
  asking(Conversation, (name, asked, deadlineMs) => host.call(name, asked, deadlineMs));

export function decodeEvent(event: ThreadEvent): void {
  switch (event.kind) {
    case "history":
      sessionInfo(event.session);
      arrayOf(agentMessage)(event.messages);
      return;
    case "extension_error":
      extensionError(event.error);
      return;
    case "commands":
      arrayOf(availableSlashCommand)(event.commands);
      return;
    case "interaction":
      dialogRequest(event.request);
      return;
    case "presentation":
      presentationRequest(event.request);
      return;
    case "command_output":
      str(event.text);
      return;
    case "pi": {
      const type = isObject(event.event) ? event.event.type : undefined;
      const decoder = typeof type === "string" ? PI_EVENTS[type] : undefined;
      if (decoder === undefined) throw new Error(`no decoder for pi event ${String(type)}`);
      decoder(event.event);
      return;
    }
    default:
      throw new Error(`the thread host sent a ${event.kind} event`);
  }
}

/** Pi reads user skills in $HOME/.agents independently of its agent directory (TST-139). */
export class PiSandbox {
  readonly root = mkdtempSync(join(tmpdir(), "omfp-thread-"));
  readonly home = join(this.root, "home");
  private readonly saved = {
    home: process.env.HOME,
    dir: process.env.PI_CODING_AGENT_DIR,
    offline: process.env.PI_OFFLINE,
  };

  constructor() {
    // Set before any worker starts: pi reads them where `agentDir` is not passed (its tool binaries, crash log).
    mkdirSync(this.home);
    process.env.HOME = this.home;
    process.env.PI_CODING_AGENT_DIR = join(this.root, "agent");
    process.env.PI_OFFLINE = "1";
  }

  init(script: string): ThreadInit {
    return {
      threadId: "thread-1",
      workspaceId: "workspace-1",
      cwd: this.root,
      sessionDir: join(this.root, "sessions"),
      agentDir: join(this.root, "agent"),
      model: { faux: script },
      maxDepth: DEFAULT_MAX_DEPTH,
      depth: 0,
      localDir: join(this.root, "sessions", "local"),
      codemode: true,
      compaction: { enabled: true },
      retry: { enabled: true },
      queue: { steering: "all", followUp: "one-at-a-time" },
    };
  }

  dispose(): void {
    restore("HOME", this.saved.home);
    restore("PI_CODING_AGENT_DIR", this.saved.dir);
    restore("PI_OFFLINE", this.saved.offline);
    rmSync(this.root, { recursive: true, force: true });
  }
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** One line per transcript message: its role and its text, tool calls and tool results. */
export function summary(messages: readonly AgentMessage[]): string[] {
  return messages.map((message) => {
    const content: unknown = message.content;
    const blocks: unknown[] =
      typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    const parts = blocks.map((block) => {
      if (!isObject(block)) return String(block);
      return block.type === "toolCall"
        ? `call ${String(block.name)} ${JSON.stringify(block.arguments)}`
        : String(block.text);
    });
    return `${message.role}: ${parts.join(" | ")}`;
  });
}

/** The transcript of `state` as `summary` lines. */
export function transcript(state: ThreadState): string[] {
  return summary(state.transcript.map((entry) => entry.message));
}
