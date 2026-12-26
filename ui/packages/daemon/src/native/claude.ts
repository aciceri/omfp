/**
 * One local Claude Agent SDK query per thread (DMN-1732). The SDK and executable belong to the configured
 * profile. The SDK owns conversation history and native tools. Raw SDK exceptions never leave this worker.
 */
import { pathToFileURL } from "node:url";
import { type AssistantContent, decode, isObject, type ThreadEvent } from "@omfp/core";
import type { ModelChoiceState } from "../agent/operations.ts";
import { RpcFailure } from "../rpc.ts";
import { admission, type NativeOptions } from "./account.ts";
import { Approvals } from "./approvals.ts";
import { Cards } from "./cards.ts";
import type { NativeThinking, Session, Turn } from "./conversation.ts";
import { observe, requireTools } from "./readiness.ts";
import { lost } from "./requests.ts";
import { NativeResources } from "./resources.ts";

type Message = Parameters<Session["run"]>[0];
type Publish = (event: ThreadEvent) => void;

interface Query {
  accountInfo?(): Promise<unknown>;
  setMcpServers?(servers: {
    readonly omfp: NonNullable<NativeOptions["bridge"]> & { readonly type: "stdio" };
  }): Promise<unknown>;
  mcpServerStatus?(): Promise<unknown>;
  supportedModels?(): Promise<unknown>;
  getSettings?(): Promise<unknown>;
  applyFlagSettings?(settings: { readonly effortLevel?: string | null }): Promise<void>;
  initializationResult(): Promise<unknown>;
  setPermissionMode(mode: string): Promise<void>;
  interrupt(): Promise<unknown>;
  next(): Promise<IteratorResult<unknown>>;
}

interface ClaudeModelEntry {
  readonly value: string;
  readonly resolvedModel?: string;
  readonly displayName: string;
  readonly supportsEffort: boolean;
  readonly supportedEffortLevels: readonly string[];
}

function parseClaudeModels(raw: unknown): readonly ClaudeModelEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: ClaudeModelEntry[] = [];
  for (const item of raw) {
    if (!isObject(item) || typeof item.value !== "string" || !item.value.trim()) continue;
    const seen = new Set<string>();
    const levels: string[] = [];
    if (Array.isArray(item.supportedEffortLevels)) {
      for (const candidate of item.supportedEffortLevels) {
        if (typeof candidate !== "string") continue;
        const level = candidate.trim();
        if (!level || seen.has(level)) continue;
        seen.add(level);
        levels.push(level);
      }
    }
    const resolvedModel =
      typeof item.resolvedModel === "string" && item.resolvedModel.trim() ? item.resolvedModel.trim() : undefined;
    const displayName =
      typeof item.displayName === "string" && item.displayName.trim() ? item.displayName.trim() : item.value;
    entries.push({
      value: item.value,
      ...(resolvedModel === undefined ? {} : { resolvedModel }),
      displayName,
      supportsEffort: item.supportsEffort === true || (item.supportsEffort !== false && levels.length > 0),
      supportedEffortLevels: levels,
    });
  }
  return entries;
}

function matchClaudeModel(
  models: readonly ClaudeModelEntry[],
  activeId: string | undefined,
): ClaudeModelEntry | undefined {
  if (activeId !== undefined) {
    const lower = activeId.toLowerCase();
    const direct = models.find(
      (entry) =>
        entry.value === activeId ||
        entry.resolvedModel === activeId ||
        entry.value.toLowerCase() === lower ||
        entry.resolvedModel?.toLowerCase() === lower,
    );
    if (direct) return direct;
  }
  return models.find((entry) => entry.supportsEffort && entry.supportedEffortLevels.length > 0) ?? models[0];
}

function readClaudeSettings(raw: unknown): { readonly effort?: string; readonly model?: string } {
  if (!isObject(raw)) return {};
  const applied = isObject(raw.applied) ? raw.applied : undefined;
  const effective = isObject(raw.effective) ? raw.effective : undefined;
  const effort =
    typeof applied?.effort === "string" && applied.effort.trim()
      ? applied.effort.trim()
      : typeof effective?.effortLevel === "string" && effective.effortLevel.trim()
        ? effective.effortLevel.trim()
        : undefined;
  const model = typeof effective?.model === "string" && effective.model.trim() ? effective.model.trim() : undefined;
  return {
    ...(effort === undefined ? {} : { effort }),
    ...(model === undefined ? {} : { model }),
  };
}
const Added = decode.struct({
  added: decode.bounded(decode.oneOf(["omfp"]), 1, 1),
  removed: decode.bounded(decode.str, 0),
  errors: decode.exact(decode.struct({})),
});
function isQuery(value: unknown): value is Query {
  return (
    isObject(value) &&
    ["initializationResult", "setPermissionMode", "interrupt", "next"].every((key) => typeof value[key] === "function")
  );
}

type Input = { readonly message: Message; readonly uuid: string };
class Prompts {
  #slot = Promise.withResolvers<Input | undefined>();
  constructor(private readonly sessionId: string) {}
  put(input?: Input) {
    this.#slot.resolve(input);
  }
  async *stream() {
    for (;;) {
      const value = await this.#slot.promise;
      this.#slot = Promise.withResolvers<Input | undefined>();
      if (!value) return;
      const {
        message: { text, images },
        uuid,
      } = value;
      const content = [
        ...(text ? [{ type: "text", text }] : []),
        ...(images ?? []).map((image) => ({
          type: "image",
          source: { type: "base64", media_type: image.mimeType, data: image.data },
        })),
      ];
      yield {
        type: "user",
        message: { role: "user", content },
        session_id: this.sessionId,
        uuid,
        parent_tool_use_id: null,
      };
    }
  }
}

const deny = () => ({
  behavior: "deny",
  message: "This tool needs an explicit permission that is unavailable for this turn.",
});
async function ask(questions: Approvals, name: string, input: unknown, context: unknown) {
  if (!isObject(input) || !isObject(context) || !(context.signal instanceof AbortSignal) || context.signal.aborted)
    return deny();
  const summary = JSON.stringify(input);
  if (summary.length > 8192) return deny();
  const answer = Promise.withResolvers<boolean>();
  const cancel = questions.ask(`Allow Claude to use ${name}?`, summary, (decision) =>
    answer.resolve(decision === "allow"),
  );
  if (!cancel) return deny();
  context.signal.addEventListener("abort", cancel, { once: true });
  try {
    return (await answer.promise) ? { behavior: "allow", updatedInput: input } : deny();
  } finally {
    context.signal.removeEventListener("abort", cancel);
  }
}

function output(turn: Turn, frame: Record<string, unknown>, tools: Cards) {
  if (frame.parent_tool_use_id != null) return;
  if (frame.type === "stream_event" && isObject(frame.event)) {
    const event = frame.event;
    if (event.type === "message_start")
      turn.emit({
        type: "message_start",
        message: { role: "assistant", content: [], provider: "claude", timestamp: Date.now() },
      });
    if (
      event.type === "content_block_delta" &&
      isObject(event.delta) &&
      event.delta.type === "text_delta" &&
      typeof event.delta.text === "string"
    ) {
      turn.emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: event.delta.text },
      });
    }
  }
  if (!isObject(frame.message) || !Array.isArray(frame.message.content)) return;
  const blocks = frame.message.content.filter(isObject);
  if (frame.type === "assistant") {
    const content: AssistantContent[] = [];
    for (const block of blocks) {
      if (block.type === "text" && typeof block.text === "string") content.push({ type: "text", text: block.text });
      if (block.type !== "tool_use" || typeof block.id !== "string" || typeof block.name !== "string") continue;
      const call = tools.start(block.id, block.name);
      if (call) content.push(call);
    }
    turn.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content,
        provider: "claude",
        timestamp: Date.now(),
        stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
      },
    });
  }
  if (frame.type === "user") {
    for (const block of blocks) {
      const toolCallId = block.tool_use_id;
      if (block.type !== "tool_result" || typeof toolCallId !== "string") continue;
      tools.finish(
        toolCallId,
        block.is_error === true
          ? "failed"
          : block.is_error === undefined || block.is_error === false
            ? "completed"
            : "unknown",
        typeof block.content === "string" ? block.content : undefined,
      );
    }
  }
}

export async function openClaude(
  options: NativeOptions & { readonly sdk: string },
  resume: string | undefined,
  publish: Publish,
) {
  const id = resume ?? crypto.randomUUID();
  const full = options.access === "full";
  const mode = full ? "bypassPermissions" : "default";
  const prompts = new Prompts(id);
  let active: Turn | undefined;
  let query: Query;
  let claudeModels: readonly ClaudeModelEntry[] = [];
  let activeModelId: string | undefined = options.model;
  let currentLevel: string | undefined;
  const check = admission("claude", options, async () => query.accountInfo?.());
  const questions = new Approvals(check, publish);
  const resources = new NativeResources();
  try {
    const sdk: unknown = await import(pathToFileURL(options.sdk).href);
    if (!isObject(sdk) || typeof sdk.query !== "function") throw lost("SDK export");
    const candidate: unknown = sdk.query({
      prompt: prompts.stream(),
      options: {
        cwd: options.cwd,
        env: { ...options.env },
        pathToClaudeCodeExecutable: options.command[0],
        permissionMode: mode,
        ...(full ? { allowDangerouslySkipPermissions: true } : {}),
        ...(resume ? { resume } : { sessionId: id }),
        ...(options.model ? { model: options.model } : {}),
        ...(options.thinkingLevel ? { effort: options.thinkingLevel } : {}),
        settingSources: ["user", "project", "local"],
        includePartialMessages: true,
        canUseTool: async (name: string, input: unknown, context: unknown) =>
          full || !active || active.signal.aborted ? deny() : ask(questions, name, input, context),
      },
    });
    if (!isObject(candidate)) throw lost("SDK query");
    // The SDK's synchronous close only signals EOF. Its async disposer also waits for the CLI (DMN-1805).
    const dispose = Symbol.asyncDispose in candidate ? candidate[Symbol.asyncDispose] : undefined;
    const close = typeof dispose === "function" ? dispose : candidate.close;
    if (typeof close !== "function") throw lost("SDK close");
    resources.defer("Claude", () => close.call(candidate));
    if (!isQuery(candidate)) throw lost("SDK query");
    query = candidate;
    const init = await query.initializationResult();
    if (!isObject(init) || !Array.isArray(init.commands)) throw lost("SDK initialization");
    claudeModels = parseClaudeModels(init.models);
    if (claudeModels.length === 0 && typeof query.supportedModels === "function") {
      const listed = await observe(undefined, async () => query.supportedModels?.()).catch(() => undefined);
      claudeModels = parseClaudeModels(listed);
    }
    if (typeof query.getSettings === "function") {
      const settings = await observe(undefined, async () => query.getSettings?.()).catch(() => undefined);
      const parsed = readClaudeSettings(settings);
      if (activeModelId === undefined && parsed.model !== undefined) activeModelId = parsed.model;
      if (parsed.effort !== undefined) currentLevel = parsed.effort;
    }
    // Ask the installed CLI to apply this mode before releasing any input.
    await query.setPermissionMode(mode);
    await check(() => undefined);
  } catch (error) {
    prompts.put();
    if (error instanceof RpcFailure && (error.code === "unauthorized" || error.code === "conflict"))
      return resources.failed(error);
    return resources.failed(
      new RpcFailure(
        "unsupported",
        "Claude Code could not prepare this session and its access mode. No prompt was sent. Check the installed Agent SDK, CLI and profile settings.",
      ),
    );
  }
  // Some SDKs put launch-time MCP configuration on the command line. Send the private
  // environment over the running session's control channel only (DMN-1784).
  const { bridge } = options;
  if (bridge) {
    const added = await observe(undefined, async () =>
      decode.decodeOrUndefined(Added, await query.setMcpServers?.({ omfp: { type: "stdio", ...bridge } })),
    );
    if (!added) {
      prompts.put();
      return resources.failed(
        new RpcFailure(
          "unsupported",
          "Claude Code could not confirm the OMFP tool connection. No prompt was sent. Check the SDK and CLI for setMcpServers support, or choose native tools only.",
        ),
      );
    }
  }
  const availableLevels = (): readonly string[] => {
    const matched = matchClaudeModel(claudeModels, activeModelId);
    if (!matched?.supportsEffort) return [];
    return matched.supportedEffortLevels;
  };
  const currentChoice = (): ModelChoiceState => {
    const matched = matchClaudeModel(claudeModels, activeModelId);
    const levels = availableLevels();
    const idValue = activeModelId ?? matched?.resolvedModel ?? matched?.value;
    const model =
      idValue === undefined ? null : { provider: "claude", id: idValue, name: matched?.displayName ?? idValue };
    const thinkingLevel =
      currentLevel !== undefined && levels.includes(currentLevel)
        ? currentLevel
        : options.thinkingLevel !== undefined && levels.includes(options.thinkingLevel)
          ? options.thinkingLevel
          : levels.includes("high")
            ? "high"
            : (levels[0] ?? "");
    return { model, thinkingLevel };
  };
  const initialLevels = availableLevels();
  if (currentLevel === undefined) {
    currentLevel =
      options.thinkingLevel !== undefined && initialLevels.includes(options.thinkingLevel)
        ? options.thinkingLevel
        : initialLevels.includes("high")
          ? "high"
          : initialLevels[0];
  }
  const applyFlagSettings = query.applyFlagSettings;
  const thinking: NativeThinking | undefined =
    typeof applyFlagSettings === "function" && initialLevels.length > 0
      ? {
          levels: () => [...availableLevels()],
          current: () => currentChoice(),
          async set(level: string) {
            const levels = availableLevels();
            if (!levels.includes(level))
              throw new RpcFailure(
                "bad_request",
                `Unknown reasoning level ${level}. Choose one of: ${levels.join(", ")}.`,
              );
            try {
              await applyFlagSettings.call(query, { effortLevel: level });
            } catch {
              throw new RpcFailure(
                "unsupported",
                "Claude Code could not apply the requested reasoning level. The previous setting remains in force.",
              );
            }
            currentLevel = level;
            return currentChoice();
          },
        }
      : undefined;
  return {
    id,
    ...(thinking === undefined ? {} : { thinking }),
    async close() {
      questions.clear();
      prompts.put();
      await resources.close();
    },
    answer: questions.answer,
    async run(message: Message, turn: Turn) {
      if (options.bridge) await requireTools("claude", turn.signal, async () => query.mcpServerStatus?.());
      const uuid = crypto.randomUUID();
      const interrupted = Promise.withResolvers<never>();
      let deadline: Timer | undefined;
      const interrupt = () => {
        questions.clear();
        const fail = () => {
          if (active !== turn) return;
          interrupted.reject(lost("Claude interrupt"));
          // Session drainage observes this same attempt, including any failure, after the interrupted turn.
          void resources.close().catch(() => {});
        };
        deadline = setTimeout(fail, 12_000);
        void query.interrupt().then((receipt) => {
          if (isObject(receipt) && Array.isArray(receipt.still_queued) && receipt.still_queued.includes(uuid)) fail();
        }, fail);
      };
      const tools = new Cards("claude", turn);
      try {
        await check(() => {
          active = turn;
          turn.signal.addEventListener("abort", interrupt, { once: true });
          turn.accept();
          prompts.put({ message, uuid });
        }, turn.signal);
        const read = async () => {
          for (;;) {
            const { done, value } = await query.next();
            if (done || !isObject(value) || typeof value.type !== "string") throw lost("Claude result");
            if (value.session_id !== undefined && value.session_id !== id) throw lost("Claude identity");
            if (value.type === "system" && value.subtype === "init") {
              if (value.cwd !== options.cwd || value.permissionMode !== mode) throw lost("Claude settings");
              if (typeof value.model === "string" && value.model.trim()) activeModelId = value.model.trim();
              if (typeof value.effort === "string" && value.effort.trim()) currentLevel = value.effort.trim();
            }
            if (value.type === "result") {
              if (value.session_id !== id) throw lost("Claude result identity");
              if (!turn.signal.aborted && (value.subtype !== "success" || value.is_error === true))
                turn.emit({
                  type: "message_end",
                  message: {
                    role: "assistant",
                    content: [],
                    timestamp: Date.now(),
                    stopReason: "error",
                    errorMessage:
                      "Claude Code stopped before completing the request. Check the session and its account before retrying.",
                  },
                });
              return;
            }
            output(turn, value, tools);
          }
        };
        await Promise.race([read(), interrupted.promise]);
      } finally {
        clearTimeout(deadline);
        turn.signal.removeEventListener("abort", interrupt);
        questions.clear();
        active = undefined;
        tools.close();
      }
    },
  };
}
