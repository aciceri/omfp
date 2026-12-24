/** Test threads live in a temporary Pi environment until all their workers have stopped. */

import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentMessage, isObject, type ThreadState } from "@omfp/core";
import { Conversation } from "../../src/agent/conversation.ts";
import { asking } from "../../src/capability.ts";
import type { ThreadInit } from "../../src/contracts.ts";
import { Host, type HostHooks, type HostSpec } from "../../src/supervisor.ts";
import { DEFAULT_MAX_DEPTH } from "../../src/workspace/settings.ts";

/** The conversation with the agent of the thread host `host`, as the kernel has it. */
export const conversationWith = (host: Host) =>
  asking(Conversation, (name, asked, deadlineMs) => host.call(name, asked, deadlineMs));

/** Share one home across restarts in a test. Drain even a partially started host before removing its files. */
export function useThreadHosts(script: string) {
  let active: { sandbox: PiSandbox; hosts: Host[] } | undefined;

  function current() {
    if (!active) throw new Error("A thread host needs an active test with a temporary home. No test is running.");
    return active;
  }

  beforeEach(() => {
    active = { sandbox: new PiSandbox(), hosts: [] };
  });
  afterEach(async () => {
    const { hosts, sandbox } = current();
    active = undefined;
    try {
      await Promise.all(hosts.map((host) => host.stop()));
    } finally {
      sandbox.dispose();
    }
  });

  return Object.freeze({
    init: (override = script) => current().sandbox.init(override),
    host(spec: HostSpec, hooks: HostHooks) {
      const { hosts } = current();
      const host = new Host(spec, hooks);
      hosts.push(host);
      return host;
    },
  });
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
