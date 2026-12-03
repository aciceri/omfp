/**
 * Subagents of threads (#396): `thread.subagents`, `thread.subagent_steer` and `thread.subagent_cancel` go to the
 * thread's host (`pi/features/subagents.ts`), which runs them; a thread whose host does not run has no running
 * subagent, and these calls never start it (showing a thread starts nothing, UI-998). `thread.subagent_messages`
 * reads the subagent's own session file (`<sessionDir>/subagents/<id>/*.jsonl`, the newest) from `fromByte`, so a
 * transcript stays readable after its subagent, or its thread's host, ended. Thread hosts ask `subagents.user_dir`
 * where the user's agent definitions are (`<config>/agents`). When a thread's host goes away, its subagents went with
 * it: what its state still shows running ends `aborted` (AGT-390).
 */

import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { type AgentMessage, isObject } from "@omfp/core";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";
import {
  type HostCancelParams,
  type HostSteerParams,
  SUBAGENT_ID,
  SUBAGENT_SESSIONS,
  SubagentHostMethods,
  SubagentKernelMethods,
  type UserAgentsDir,
} from "../pi/features/subagents/contract.ts";
import { RpcFailure } from "../rpc.ts";

/** One page of a subagent's transcript (`thread.subagent_messages`). */
export interface SubagentMessagesPage {
  messages: AgentMessage[];
  /** Where the next read starts: after the last complete line read. */
  nextByte: number;
  /** The file is shorter than `fromByte` (it was replaced): the page starts from its beginning. */
  reset?: true;
}

const NEWLINE = 0x0a;

export function install(k: KernelContext): void {
  k.methods.define(SubagentKernelMethods.userDir, (_params, call): UserAgentsDir => {
    if (call.principal.kind !== "agent") {
      throw new RpcFailure("bad_request", `\`${SubagentKernelMethods.userDir}\` is for thread hosts`);
    }
    const configDir = k.paths.configDir;
    return { dir: configDir === undefined ? null : join(configDir, "agents") };
  });
  k.methods.define("thread.subagents", async (raw) => {
    const thread = k.threads.require(new Params("thread.subagents", raw).string("threadId"));
    if (thread.hostState !== "running") return { subagents: [] };
    return await thread.call(SubagentHostMethods.list, null);
  });
  k.methods.define("thread.subagent_messages", (raw) => subagentMessages(k, raw));
  k.methods.define("thread.subagent_steer", async (raw) => {
    const params = new Params("thread.subagent_steer", raw);
    const { thread, subagentId } = subagentOf(k, params);
    const steer: HostSteerParams = { subagentId, text: params.string("text") };
    await thread.call(SubagentHostMethods.steer, steer);
    return {};
  });
  k.methods.define("thread.subagent_cancel", async (raw) => {
    const { thread, subagentId } = subagentOf(k, new Params("thread.subagent_cancel", raw));
    const cancel: HostCancelParams = { subagentId };
    await thread.call(SubagentHostMethods.cancel, cancel);
    return {};
  });
  // A host that went away took its subagents with it (AGT-390); after the event that says so, not inside it.
  k.threads.onEvent((thread, event) => {
    if (event.kind === "process" && (event.state.state === "failed" || event.state.state === "stopped")) {
      queueMicrotask(() => abandonSubagents(thread));
    }
  });
}

/**
 * Ends what the thread's state still shows running of its host's subagents: each `aborted`, each `task` card with a
 * result for every subagent (`aborted` for those that had none) and its background state ended.
 */
function abandonSubagents(thread: ThreadRuntime): void {
  const { subagents, tools } = thread.state;
  for (const { lifecycle } of Object.values(subagents)) {
    if (lifecycle?.status === "started") {
      thread.push({ kind: "subagent_lifecycle", payload: { ...lifecycle, status: "aborted" } });
    }
  }
  for (const run of tools) {
    if (run.tool_name !== "task" || run.background?.state !== "running") continue;
    const latest = run.partial_result ?? run.result;
    const details = isObject(latest) && isObject(latest.details) ? latest.details : {};
    const reported = new Map(
      (Array.isArray(details.results) ? details.results : []).flatMap((record) =>
        isObject(record) && typeof record.id === "string" ? [[record.id, record] as const] : [],
      ),
    );
    const results = (Array.isArray(details.progress) ? details.progress : []).flatMap((entry) => {
      if (!isObject(entry) || typeof entry.id !== "string") return [];
      return [reported.get(entry.id) ?? { id: entry.id, status: "aborted", aborted: true, exitCode: 1 }];
    });
    const statuses = results.map((record) => record.status);
    const state = statuses.includes("failed")
      ? "failed"
      : statuses.every((status) => status === "aborted")
        ? "cancelled"
        : "completed";
    const content = isObject(latest) && Array.isArray(latest.content) ? latest.content : [];
    thread.push({
      kind: "pi",
      event: {
        type: "tool_execution_update",
        toolCallId: run.tool_call_id,
        toolName: run.tool_name,
        partialResult: {
          content,
          details: { ...details, results, async: { state, jobId: run.background.job_id, type: "task" } },
        },
      },
    });
  }
}

/** The running thread and the subagent id of a steer or cancel; `not_found` when the thread's host does not run. */
function subagentOf(k: KernelContext, params: Params): { thread: ThreadRuntime; subagentId: string } {
  const thread = k.threads.require(params.string("threadId"));
  const subagentId = checkedId(params, params.string("subagentId"));
  if (thread.hostState !== "running") throw new RpcFailure("not_found", `no subagent \`${subagentId}\` is running`);
  return { thread, subagentId };
}

function checkedId(params: Params, id: string): string {
  if (!SUBAGENT_ID.test(id)) throw params.invalid(`\`${id}\` is not a subagent id`);
  return id;
}

async function subagentMessages(k: KernelContext, raw: unknown): Promise<SubagentMessagesPage> {
  const params = new Params("thread.subagent_messages", raw);
  const thread = k.threads.require(params.string("threadId"));
  const subagentId = checkedId(params, params.string("subagentId"));
  const fromByte = params.raw("fromByte") ?? 0;
  if (typeof fromByte !== "number" || !Number.isSafeInteger(fromByte) || fromByte < 0) {
    throw params.invalid("`fromByte` must be a non-negative integer");
  }
  const file = await newestSession(join(thread.sessionDir, SUBAGENT_SESSIONS, subagentId));
  if (file === undefined) {
    throw new RpcFailure("not_found", `thread ${thread.id} has no subagent \`${subagentId}\``);
  }
  return await readPage(file, fromByte);
}

/** The complete lines of `file` from byte `fromByte` (from 0, `reset`, when the file is shorter), as messages. */
export async function readPage(file: string, fromByte: number): Promise<SubagentMessagesPage> {
  const blob = Bun.file(file);
  const reset = fromByte > blob.size;
  const start = reset ? 0 : fromByte;
  const bytes = new Uint8Array(await blob.slice(start).arrayBuffer());
  const end = bytes.lastIndexOf(NEWLINE) + 1;
  const messages: AgentMessage[] = [];
  const text = new TextDecoder().decode(bytes.subarray(0, end));
  for (const line of text.split("\n")) {
    const message = lineMessage(line);
    if (message !== undefined) messages.push(message);
  }
  return { messages, nextByte: start + end, ...(reset ? { reset: true as const } : {}) };
}

/** The message of a session line: a `message` entry, except pi's `system` messages; `undefined` otherwise. */
function lineMessage(line: string): AgentMessage | undefined {
  if (line.trim() === "") return undefined;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof entry !== "object" || entry === null || !("type" in entry) || entry.type !== "message") return undefined;
  const message = "message" in entry ? entry.message : undefined;
  if (typeof message !== "object" || message === null || !("role" in message) || message.role === "system") {
    return undefined;
  }
  return message as AgentMessage;
}

/** The newest `*.jsonl` file of `dir`; `undefined` when there is none. */
async function newestSession(dir: string): Promise<string | undefined> {
  const names = await readdir(dir).catch(() => []);
  let newest: { file: string; modified: number } | undefined;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const file = join(dir, name);
    const info = await stat(file).catch(() => undefined);
    if (info === undefined || !info.isFile()) continue;
    if (newest === undefined || info.mtimeMs > newest.modified) newest = { file, modified: info.mtimeMs };
  }
  return newest?.file;
}
