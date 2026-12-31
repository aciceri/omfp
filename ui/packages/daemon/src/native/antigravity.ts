/**
 * The installed Antigravity CLI owns authentication and session history (DMN-1813, DMN-1796, DMN-1811).
 * ACP 1 tags callbacks with a session, not a turn. Use each pipe for a single prompt, then
 * resume the same native ID on a fresh pipe. Never attribute a late callback to the next turn.
 */
import { isObject, type ThreadEvent } from "@omfp/core";
import { LONG_CALL_DEADLINE_MS } from "../agent/conversation.ts";
import type { ModelChoiceState } from "../agent/operations.ts";
import { RpcFailure } from "../rpc.ts";
import { admission, type NativeOptions } from "./account.ts";
import { omfpTool, permission } from "./acp-permission.ts";
import { Approvals, type Decision } from "./approvals.ts";
import type { Bridge } from "./bridge.ts";
import { Cards } from "./cards.ts";
import { type AcpSelect, acpChoices, antigravityModel } from "./catalog.ts";
import { type ModelPick, type NativeChoices, type Session, type Turn, unknownLevel } from "./conversation.ts";
import { type Incoming, lost, requests } from "./requests.ts";
import { NativeResources } from "./resources.ts";
import { NativeIds } from "./temporary.ts";

type Message = Parameters<Session["run"]>[0];
type Peer = ReturnType<typeof requests>;
function refusal(code: number) {
  if (code === -32000)
    return new RpcFailure(
      "unauthorized",
      "Antigravity requires sign-in. No prompt was accepted. Sign in with agy in this profile and retry.",
    );
  if (code === -32002)
    return new RpcFailure(
      "conflict",
      "Antigravity could not find this session. Nothing was sent. Restore the original profile or start another thread.",
    );
  return;
}
function incompatible() {
  return new RpcFailure(
    "unsupported",
    "Antigravity needs ACP 1 with resume, images and default permissions. No prompt was sent. Check the installed CLI and session settings.",
  );
}

class Reply {
  readonly cards: Cards;
  readonly #chunks: string[] = [];
  #length = 0;
  #unansweredFailure = false;
  constructor(
    readonly turn: Turn,
    readonly connected: boolean,
  ) {
    this.cards = new Cards("antigravity", turn);
  }
  update(raw: unknown) {
    if (!isObject(raw)) throw lost("Antigravity update");
    const { sessionUpdate, content, toolCallId, kind, status, currentModeId } = raw;
    if (sessionUpdate === "current_mode_update" && currentModeId !== "default")
      throw lost("Antigravity permission mode");
    if (sessionUpdate === "agent_message_chunk") {
      if (!isObject(content) || content.type !== "text" || typeof content.text !== "string")
        throw lost("Antigravity text");
      this.turn.accept();
      // Flush between complete ACP chunks. The buffer belongs to one message, never the turn (DMN-2115).
      if (this.#length + content.text.length > 2_097_152 || this.#chunks.length >= 65_536) this.flush();
      this.#length += content.text.length;
      if (!this.#chunks.length)
        this.turn.emit({
          type: "message_start",
          message: {
            role: "assistant",
            provider: "antigravity",
            timestamp: Date.now(),
            content: [],
            stopReason: "pending",
          },
        });
      this.#chunks.push(content.text);
      if (this.#unansweredFailure && /\S/.test(content.text)) this.#unansweredFailure = false;
      this.turn.emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: content.text },
      });
    } else if (sessionUpdate === "tool_call" || sessionUpdate === "tool_call_update") {
      if (typeof toolCallId !== "string") throw lost("Antigravity tool ID");
      this.turn.accept();
      this.flush();
      if (sessionUpdate === "tool_call") {
        const tool = this.connected ? omfpTool(raw) : undefined;
        this.cards.announce(toolCallId, tool ?? (typeof kind === "string" ? kind : "tool"));
      }
      if (status === "completed" || status === "failed") {
        if (this.cards.finish(toolCallId, status) && status === "failed") this.#unansweredFailure = true;
      }
    }
  }
  flush() {
    if (!this.#chunks.length) return;
    const text = this.#chunks.join("");
    this.#chunks.length = 0;
    this.#length = 0;
    this.turn.emit({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "antigravity",
        timestamp: Date.now(),
        content: [{ type: "text", text }],
        stopReason: "stop",
      },
    });
  }
  finish(reason: unknown) {
    if (
      reason !== "end_turn" &&
      reason !== "cancelled" &&
      reason !== "max_tokens" &&
      reason !== "max_turn_requests" &&
      reason !== "refusal"
    )
      throw lost("Antigravity terminal reason");
    this.turn.accept();
    this.flush();
    if (reason === "cancelled" && this.turn.signal.aborted) return;
    if (reason === "end_turn" && (!this.#unansweredFailure || this.turn.signal.aborted)) return;
    const errorMessage =
      reason === "end_turn"
        ? "Antigravity returned no answer after a tool failed. Earlier actions may already have run. Check the workspace before retrying."
        : "Antigravity stopped before finishing this turn. Check the native session and its limits before continuing.";
    this.turn.emit({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "antigravity",
        timestamp: Date.now(),
        content: [],
        stopReason: "error",
        errorMessage,
      },
    });
  }
}

// An ACP permission identifies an option supplied by this specific request (DMN-1797).
function answer(rpc: Peer, frame: Incoming, reply: Reply | undefined, questions: Approvals, full: boolean) {
  const { id, method, params } = frame;
  if (method !== "session/request_permission") {
    rpc.send({ jsonrpc: "2.0", id, error: { code: -32601, message: "This client does not implement that method." } });
    return;
  }
  const action = reply && !reply.turn.signal.aborted ? permission(params, reply.connected) : undefined;
  const decide = (choice: Decision) => {
    if (!rpc.waiting) return;
    const optionId = choice === "allow" ? action?.yes : choice === "deny" ? action?.no : undefined;
    const outcome = optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" };
    rpc.send({ jsonrpc: "2.0", id, result: { outcome } });
  };
  if (!reply || !action) return decide("cancel");
  reply.turn.accept();
  if (full) void questions.automatic(decide).catch(() => rpc.close());
  else if (action.message) questions.ask("Allow this Antigravity action once?", action.message, decide);
  else decide("deny");
}

interface AntigravityOptions extends Omit<NativeOptions, "bridge"> {
  readonly openTools?: (onInvocation: () => void) => Bridge;
}

function servers(bridge: Bridge | undefined) {
  if (!bridge) return [];
  const { command, args, env } = bridge.config;
  return [{ name: "omfp", command, args, env: Object.entries(env).map(([name, value]) => ({ name, value })) }];
}

export async function openAntigravity(
  options: AntigravityOptions,
  resume: string | undefined,
  publish: (event: ThreadEvent) => void,
) {
  const { GEMINI_HOME: store } = options.env;
  if (!store || options.login || options.organization || "bridge" in options)
    throw new RpcFailure(
      "unsupported",
      "Antigravity needs its own local CLI profile. No prompt was sent. Check the home and remove unsupported settings.",
    );
  const command = [
    ...options.command,
    "acp",
    "--gemini-dir",
    store,
    "--app-data-dir",
    "antigravity-acp",
    "--disable-telemetry",
  ];
  const check = admission("antigravity", options, async () => undefined);
  const questions = new Approvals(check, publish);
  let modelOption: AcpSelect | undefined;
  let thoughtOption: AcpSelect | undefined;
  let desiredModel = options.model;
  let desiredLevel = options.thinkingLevel;
  /** The levels of a model chosen while no idle session could describe them: its next connection does. */
  let expectedLevels: readonly string[] | undefined;
  let inTurn = false;
  const applyConfigOptions = (raw: unknown) => {
    if (!Array.isArray(raw)) return;
    const parsed = acpChoices(raw);
    modelOption = parsed.model ?? modelOption;
    // A model without levels has no such option. Keep none, so that no level of another model is offered.
    thoughtOption = parsed.thought;
    if (desiredModel === undefined || modelOption?.current === desiredModel) expectedLevels = undefined;
  };
  async function connect(previous: string | undefined, signal?: AbortSignal) {
    let reply: Reply | undefined;
    let id: string | undefined;
    const seen = new NativeIds();
    options.authorize?.();
    const rpc: Peer = requests(
      { ...options, command },
      (frame) => {
        const active = rpc.waiting && id !== undefined && frame.params.sessionId === id ? reply : undefined;
        if (frame.id !== undefined) {
          if (!seen.add(frame.id)) throw lost("duplicate Antigravity request ID");
          answer(rpc, frame, active, questions, options.access === "full");
        } else if (frame.method === "session/update") {
          const update = frame.params.update;
          if (
            id !== undefined &&
            frame.params.sessionId === id &&
            isObject(update) &&
            update.sessionUpdate === "config_option_update"
          ) {
            applyConfigOptions(update.configOptions);
          }
          active?.update(update);
        }
      },
      "jsonrpc",
      refusal,
    );
    const owned = new NativeResources();
    owned.defer("Antigravity", () => seen.close());
    owned.defer("Antigravity", rpc.close);
    let bridge: Bridge | undefined;
    try {
      const hello = await rpc.ask("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "omfp", version: "1" },
      });
      const caps = hello.agentCapabilities;
      if (
        hello.protocolVersion !== 1 ||
        !isObject(caps) ||
        !isObject(caps.sessionCapabilities) ||
        !isObject(caps.sessionCapabilities.resume) ||
        !isObject(caps.promptCapabilities) ||
        caps.promptCapabilities.image !== true
      )
        throw incompatible();
      bridge = options.openTools?.(() => reply?.turn.accept());
      if (bridge) owned.defer("bridge", bridge.close);
      const session = await check(
        () =>
          rpc.ask(
            previous ? "session/resume" : "session/new",
            {
              cwd: options.cwd,
              mcpServers: servers(bridge),
              ...(previous && { sessionId: previous }),
            },
            30_000,
          ),
        signal,
      );
      const received = session.sessionId === undefined ? previous : session.sessionId;
      if (
        typeof received !== "string" ||
        !received.trim() ||
        received.length > 256 ||
        (previous !== undefined && received !== previous)
      )
        throw new RpcFailure(
          "conflict",
          "Antigravity did not confirm the original session. Nothing was sent. Check the profile and thread.",
        );
      if (!isObject(session.modes) || session.modes.currentModeId !== "default") throw incompatible();
      applyConfigOptions(session.configOptions);
      const choose = async ({ configId }: AcpSelect, value: string) => {
        const updated = await rpc.ask("session/set_config_option", { sessionId: received, configId, value }, 15_000);
        applyConfigOptions(updated.configOptions);
      };
      if (desiredModel !== undefined && modelOption && modelOption.current !== desiredModel)
        await choose(modelOption, desiredModel);
      if (
        desiredLevel !== undefined &&
        thoughtOption?.options.some((option) => option.value === desiredLevel) &&
        thoughtOption.current !== desiredLevel
      )
        await choose(thoughtOption, desiredLevel);
      // ACP 1 has no per-session tool inventory. Require a tools/list over this exact channel.
      await bridge?.ready();
      id = received;
    } catch (error) {
      return owned.failed(error);
    }
    return {
      id,
      close: owned.close,
      failed: (error: unknown) => owned.failed(error),
      async setConfigOption(configId: string, value: string) {
        const updated = await rpc.ask("session/set_config_option", { sessionId: id, configId, value }, 15_000);
        applyConfigOptions(updated.configOptions);
      },
      async run({ text, images }: Message, turn: Turn) {
        const response = new Reply(turn, bridge !== undefined);
        let leave: (() => void) | undefined;
        let timer: Timer | undefined;
        const interrupt = () => {
          timer = setTimeout(() => void rpc.close(), 12_000);
          try {
            questions.clear();
            rpc.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: id } });
          } catch {
            void rpc.close();
          }
        };
        try {
          const result = await check(() => {
            reply = response;
            leave = bridge?.enter(turn.signal);
            turn.signal.addEventListener("abort", interrupt, { once: true });
            const prompt = [...(text ? [{ type: "text", text }] : []), ...(images ?? [])];
            return rpc.ask(
              "session/prompt",
              { sessionId: id, prompt },
              { acceptWithinMs: LONG_CALL_DEADLINE_MS, turn },
            );
          }, turn.signal);
          response.finish(result.stopReason);
        } finally {
          leave?.();
          turn.signal.removeEventListener("abort", interrupt);
          clearTimeout(timer);
          reply = undefined;
          questions.clear();
          await response.cards.close(options.waitForDelivery);
        }
      },
    };
  }
  let live: Awaited<ReturnType<typeof connect>> | undefined = await connect(resume);
  const id = live.id;
  const selected = () => desiredModel ?? modelOption?.current;
  const levels = () => expectedLevels ?? thoughtOption?.options.map((option) => option.value) ?? [];
  const current = (): ModelChoiceState => {
    const model = selected();
    const offered = levels();
    const level =
      desiredLevel !== undefined && offered.includes(desiredLevel) ? desiredLevel : (thoughtOption?.current ?? "");
    return {
      model:
        model === undefined
          ? null
          : {
              provider: "antigravity",
              id: model,
              name: modelOption?.options.find((option) => option.value === model)?.name ?? model,
            },
      thinkingLevel: offered.includes(level) ? level : "",
    };
  };
  /** A turn owns its connection, so a choice made meanwhile waits for the next one. */
  const applyNow = async (option: AcpSelect | undefined, value: string, refused: string) => {
    if (!live || inTurn || !option) return;
    try {
      await live.setConfigOption(option.configId, value);
    } catch {
      throw new RpcFailure("unsupported", refused);
    }
  };
  const setLevel = async (level: string) => {
    await applyNow(
      thoughtOption,
      level,
      "Antigravity could not apply the requested reasoning level. The previous setting remains in force.",
    );
    desiredLevel = level;
  };
  const choices: NativeChoices | undefined =
    modelOption === undefined && thoughtOption === undefined
      ? undefined
      : {
          list: () =>
            (modelOption?.options ?? []).map((option) =>
              option.value === modelOption?.current
                ? antigravityModel(option, thoughtOption, true)
                : { provider: "antigravity", id: option.value, name: option.name },
            ),
          current,
          ...(modelOption !== undefined && {
            async setModel({ modelId, thinkingLevel, thinkingLevels }: ModelPick) {
              await applyNow(
                modelOption,
                modelId,
                "Antigravity could not switch to this model. The previous one remains in use.",
              );
              desiredModel = modelId;
              if (!live || inTurn) expectedLevels = thinkingLevels;
              if (thinkingLevel !== undefined && levels().includes(thinkingLevel)) await setLevel(thinkingLevel);
              return current();
            },
          }),
          thinking: {
            levels,
            async set(level: string) {
              if (!levels().includes(level)) throw unknownLevel(level, levels());
              await setLevel(level);
              return current();
            },
          },
        };
  return {
    id,
    ...(choices === undefined ? {} : { choices }),
    answer: questions.answer,
    close: async () => {
      await live?.close();
    },
    async run(input: Message, turn: Turn) {
      const current = live ?? (await connect(id, turn.signal));
      live = current;
      inTurn = true;
      try {
        await current.run(input, turn);
      } catch (error) {
        return await current.failed(error);
      } finally {
        inTurn = false;
        live = undefined;
      }
      await current.close();
    },
  };
}
