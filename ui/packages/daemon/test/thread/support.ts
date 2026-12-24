/** Test threads live in a temporary Pi environment until all their workers have stopped. */

import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentMessage, isObject, type ThreadEvent, type ThreadState } from "@omfp/core";
import { type ApprovalDecision, DECIDE_METHOD } from "../../src/agent/approval.ts";
import { Conversation } from "../../src/agent/conversation.ts";
import { asking, type Does, readNotice, serve } from "../../src/capability.ts";
import { KernelRequests, type ThreadInit, ThreadNotices } from "../../src/contracts.ts";
import { type AgentContext, AgentMethods } from "../../src/features/agents/contract.ts";
import { Host } from "../../src/supervisor.ts";
import { DEFAULT_MAX_DEPTH } from "../../src/workspace/settings.ts";

/** The conversation with the agent of the thread host `host`, as the kernel has it. */
export const conversationWith = (host: Host) =>
  asking(Conversation, (name, asked, deadlineMs) => host.call(name, asked, deadlineMs));

interface TestKernel {
  readonly entry?: URL;
  readonly eval: Does<typeof KernelRequests, true>["eval"];
  readonly call?: (method: string, params: unknown) => unknown;
  readonly decide?: (args: unknown) => unknown;
  readonly event: (event: ThreadEvent) => void;
  readonly started?: (reply: unknown) => void;
}

/** Give every test worker the same port as a Pi thread. Only the answers come from the test. */
function worker(init: ThreadInit, kernel: TestKernel) {
  return new Host(
    {
      name: "thread/test",
      entry: kernel.entry ?? new URL("../../src/hosts/thread.ts", import.meta.url),
      init,
      deadlineMs: 20_000,
      heartbeatMs: 1_000,
      maxRestarts: 0,
      restartWindowMs: 60_000,
    },
    {
      attach(endpoint) {
        serve(endpoint, KernelRequests, {
          eval: kernel.eval,
          call({ method, params }) {
            if (method === AgentMethods.context) {
              return {
                threadId: init.threadId,
                workspace: { id: init.workspaceId, name: "workspace", path: init.cwd },
                agentsFiles: [],
              } satisfies AgentContext;
            }
            if (method === DECIDE_METHOD) {
              if (kernel.decide) return kernel.decide(isObject(params) ? params.args : undefined);
              return { mode: "yolo", decision: "allow" } satisfies ApprovalDecision;
            }
            return kernel.call?.(method, params) ?? null;
          },
        });
        endpoint.onNotice(ThreadNotices.event, (raw) => kernel.event(readNotice(raw)));
      },
      started: (reply) => kernel.started?.(reply),
    },
  );
}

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
    host(init: ThreadInit, kernel: TestKernel) {
      const { hosts } = current();
      const host = worker(init, kernel);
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
