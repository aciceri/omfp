// The narrow Agent SDK surface exercised by the native adapter (DMN-1732, DMN-1805).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { isObject } from "@omfp/core";

import { patchResponse } from "../swarm/repository.ts";
import { connectTools } from "./tool-client.ts";

type Options = {
  mcpServers?: unknown;
  cwd: string;
  sessionId?: string;
  resume?: string;
  permissionMode: string;
  allowDangerouslySkipPermissions?: boolean;
  model?: string;
  effort?: string;
  canUseTool(name: string, input: unknown, params: unknown): Promise<{ behavior: string }>;
};
export function query({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Options }) {
  if (options.mcpServers !== undefined)
    throw new Error("Claude launch options must never carry a private tool environment.");
  const session_id = options.sessionId ?? options.resume;
  if (!session_id || Boolean(options.sessionId) === Boolean(options.resume))
    throw new Error("Missing session identity");
  if (options.model === "partial")
    return {
      close: () => {
        throw new Error("private partial SDK");
      },
    };
  let tools: Awaited<ReturnType<typeof connectTools>>;
  let logins = 0;
  let probes = 0;
  let currentEffort = options.effort ?? "high";
  let currentModel = options.model;
  const interrupted = Promise.withResolvers<void>();
  async function* events() {
    for await (const input of prompt) {
      if (
        !isObject(input) ||
        input.session_id !== session_id ||
        !isObject(input.message) ||
        !Array.isArray(input.message.content)
      )
        throw new Error("Missing user content");
      if (options.model === "withdraw") writeFileSync(join(options.cwd, "unexpected-request"), "paid");
      const text = input.message.content[0]?.text;
      yield {
        type: "system",
        subtype: "init",
        session_id,
        cwd: options.cwd,
        permissionMode: options.permissionMode,
        ...(options.model !== "no-effort" && { effort: currentEffort }),
      };
      if (text === "lost") return;
      if (text === "wait") await interrupted.promise;
      if (text === "native-agent") {
        const call = { type: "tool_use", name: "Agent", id: "native-id", input: { prompt: "private-agent-prompt" } };
        yield { type: "assistant", session_id, message: { content: [call] } };
        yield {
          type: "assistant",
          session_id,
          parent_tool_use_id: call.id,
          message: { content: [{ type: "text", text: "private-child-text" }] },
        };
        const result = { type: "tool_result", tool_use_id: call.id, content: "private-child-report" };
        yield { type: "user", session_id, message: { content: [result, result] } };
      }
      const reply =
        (typeof text === "string" ? patchResponse(options.cwd, text) : undefined) ??
        (text === "model?"
          ? `model=${currentModel} effort=${currentEffort}`
          : text === "effort?"
            ? `effort=${currentEffort}`
            : typeof text === "string" && text.startsWith("tool:") && tools
              ? await tools.invoke(text.slice(5))
              : text === "permission"
                ? (await options.canUseTool("Bash", { command: "pwd" }, { signal: new AbortController().signal }))
                    .behavior
                : options.resume
                  ? "resumed"
                  : "started");
      const id = options.model === "wrong" ? "other" : session_id;
      yield {
        type: "assistant",
        session_id: id,
        uuid: crypto.randomUUID(),
        message: { content: [{ type: "text", text: reply }] },
      };
      yield { type: "result", subtype: "success", session_id: id, result: reply };
    }
  }
  let closed = false;
  const close = () => {
    if (closed) throw Object.assign(new Error("second cleanup"), { code: "EBUSY" });
    closed = true;
    if (options.model === "paired" || options.model === "closeOnly") throw new Error("private SDK cleanup");
    interrupted.resolve();
    return tools?.close();
  };
  return Object.assign(events(), {
    accountInfo: async () => {
      logins++;
      if (options.model === "checking" && logins === 2) return new Promise<never>(() => {});
      if (options.model === "withdraw" && logins === 2)
        writeFileSync(join(options.cwd, "..", "peers.json"), JSON.stringify({ version: 1, imports: [], exports: [] }));
      return {
        organization: options.model === "moved" && logins > 1 ? "Other" : "Studio",
        email:
          options.model === "personal" || (options.model === "switch-on-approval" && logins > 2)
            ? "personal@example.invalid"
            : "approved@example.invalid",
      };
    },
    initializationResult: async () => ({
      commands: [],
      models:
        options.model === "no-effort"
          ? []
          : [
              {
                value: "claude-opus-5-6",
                resolvedModel: "claude-opus-5-6",
                displayName: "Claude Opus 5.6",
                supportsEffort: true,
                supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
              },
              {
                value: "sonnet",
                resolvedModel: "claude-sonnet-5-6",
                displayName: "Sonnet 5.6",
                description: "Most efficient for simpler tasks",
                supportsEffort: true,
                supportedEffortLevels: ["low", "medium", "high"],
              },
              { value: "claude-haiku-4-5", displayName: "Haiku 4.5", overflow: true },
            ],
    }),
    getSettings: async () => ({ applied: { effort: currentEffort } }),
    setModel: async (model?: string) => {
      if (options.model === "reject-model") throw new Error("private model error");
      currentModel = model;
    },
    applyFlagSettings:
      options.model === "no-effort"
        ? undefined
        : async (settings: { effortLevel?: string | null }) => {
            if (options.model === "reject-effort") throw new Error("private effort error");
            if (typeof settings.effortLevel === "string") currentEffort = settings.effortLevel;
          },
    setMcpServers:
      options.model === "legacy"
        ? undefined
        : async (servers: unknown) => {
            if (options.model === "foreign") return { added: ["other"], removed: [], errors: {} };
            if (options.model === "refused")
              return { added: ["omfp"], removed: [], errors: { omfp: "private SDK failure" } };
            if (options.model === "replaced") return { added: ["omfp"], removed: ["another"], errors: {} };
            if (options.model === "noanswer") throw new Error("private SDK failure");
            tools = await connectTools(servers);
            return { added: ["omfp"], removed: [], errors: {} };
          },
    mcpServerStatus: async () => {
      if (!tools) throw new Error("A pure thread has no tool service.");
      if (options.model === "unreachable") throw new Error("private diagnostic");
      const missing = options.model === "removed" && ++probes > 1;
      const names = missing ? ["omfp_catalog"] : ["omfp_catalog", "omfp_call", "omfp_eval"];
      return [
        {
          name: "omfp",
          status: options.model === "disabled" ? "disabled" : "connected",
          tools: names.map((name) => ({ name })),
        },
      ];
    },
    setPermissionMode: async (mode: string) => {
      if (
        mode !== options.permissionMode ||
        options.model === "managed" ||
        options.model === "paired" ||
        (mode === "bypassPermissions" && !options.allowDangerouslySkipPermissions)
      )
        throw new Error("private diagnostic");
    },
    interrupt: async () => {
      if (options.model === "closeOnly") throw new Error("private SDK interrupt");
      interrupted.resolve();
      return { still_queued: [] };
    },
    close,
    async [Symbol.asyncDispose]() {
      await close();
      if (options.model === "drain") throw Object.assign(new Error("private transcript write"), { code: "EIO" });
    },
  });
}
