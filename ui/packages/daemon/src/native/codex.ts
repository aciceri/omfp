/**
 * Codex app-server over stdio (DMN-1731). Bind a native thread once, then correlate every item and interruption
 * with the turn that accepted the input. A successful interrupt request is not a terminal event.
 */
import { isObject, type ThreadEvent } from "@omfp/core";
import type { AvailableModel } from "@omfp/protocol";
import type { ModelChoiceState } from "../agent/operations.ts";
import { RpcFailure } from "../rpc.ts";
import { admission, type NativeOptions } from "./account.ts";
import { Approvals, type Decision } from "./approvals.ts";
import { Cards } from "./cards.ts";
import { codexModels, inUse, levelFor } from "./catalog.ts";
import { type NativeChoices, type Session, type Turn, unknownLevel } from "./conversation.ts";
import { requireTools } from "./readiness.ts";
import { EarlyNotifications, type Incoming, lost, requests } from "./requests.ts";
import { NativeResources } from "./resources.ts";

type Message = Parameters<Session["run"]>[0];
type Publish = (event: ThreadEvent) => void;
type Call = ReturnType<typeof requests>;
type Finished = "completed" | "interrupted" | "failed" | "lost";

function inputs({ text, images }: Message) {
  return [
    ...(text ? [{ type: "text", text, text_elements: [] }] : []),
    ...(images ?? []).map((image) => ({ type: "image", url: `data:${image.mimeType};base64,${image.data}` })),
  ];
}

class Running {
  readonly done = Promise.withResolvers<Finished>();
  readonly cards: Cards;
  readonly #early = new EarlyNotifications();
  #id: string | undefined;
  #ended = false;
  #interruptDeadline: Timer | undefined;

  constructor(
    private readonly rpc: Call,
    private readonly threadId: string,
    private readonly full: boolean,
    private readonly turn: Turn,
    private readonly questions: Approvals,
  ) {
    this.cards = new Cards("codex", turn);
  }

  get id() {
    return this.#id;
  }

  async start(accepted: Record<string, unknown>, waitForDelivery: NativeOptions["waitForDelivery"]) {
    if (!isObject(accepted.turn) || typeof accepted.turn.id !== "string" || !accepted.turn.id)
      throw lost("turn receipt");
    this.#id = accepted.turn.id;
    this.turn.accept();
    if (this.turn.signal.aborted) this.#interrupt();
    else this.turn.signal.addEventListener("abort", this.#interrupt, { once: true });
    await this.#early.drain((event) => this.receive(event), waitForDelivery);
  }

  close(waitForDelivery: NativeOptions["waitForDelivery"]) {
    this.turn.signal.removeEventListener("abort", this.#interrupt);
    clearTimeout(this.#interruptDeadline);
    this.#early.close();
    return this.cards.close(waitForDelivery);
  }

  end(reason: Finished) {
    if (this.#ended) return;
    this.#ended = true;
    clearTimeout(this.#interruptDeadline);
    this.questions.clear();
    this.done.resolve(reason);
  }

  readonly #interrupt = () => {
    if (this.#ended) return;
    this.questions.clear();
    // A receipt only acknowledges the request. Retire a peer that never sends its terminal notification.
    this.#interruptDeadline = setTimeout(() => {
      this.end("lost");
      void this.rpc.close();
    }, 12_000);
    void this.rpc.ask("turn/interrupt", { threadId: this.threadId, turnId: this.id }).catch(() => this.end("lost"));
  };

  receive(frame: Incoming) {
    const { method, params, id } = frame;
    if (this.#ended || params.threadId !== this.threadId) {
      if (id !== undefined) reject(this.rpc, id);
      return;
    }
    if (this.#id === undefined) {
      this.#early.push(frame);
      return;
    }
    if (method === "turn/completed") {
      const turn = params.turn;
      if (!isObject(turn) || turn.id !== this.#id) return;
      const status = turn.status;
      this.end(status === "completed" || status === "interrupted" || status === "failed" ? status : "lost");
      return;
    }
    if (params.turnId !== this.#id) {
      if (id !== undefined) reject(this.rpc, id);
      return;
    }
    if (id !== undefined) {
      const isCommand = method === "item/commandExecution/requestApproval";
      const isWrite = method === "item/fileChange/requestApproval";
      if ((!isCommand && !isWrite) || typeof params.itemId !== "string" || this.turn.signal.aborted) {
        reject(this.rpc, id);
        return;
      }
      const decide = (answer: Decision) => {
        if (answer !== "cancel") this.rpc.send({ id, result: { decision: answer === "allow" ? "accept" : "decline" } });
      };
      if (this.full) {
        void this.questions.automatic(decide).catch(() => this.end("lost"));
        return;
      }
      const message = isCommand ? params.command : (params.grantRoot ?? params.reason);
      if (typeof message !== "string" || message.length === 0 || message.length > 8192) {
        decide("deny");
        return;
      }
      this.questions.ask(isCommand ? "Allow this Codex command?" : "Allow this Codex file change?", message, decide);
      return;
    }
    if (method === "item/agentMessage/delta") {
      if (
        typeof params.itemId === "string" &&
        typeof params.delta === "string" &&
        !this.cards.hasCompleted(params.itemId)
      )
        this.turn.emit({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: params.delta },
        });
      return;
    }
    if (method !== "item/started" && method !== "item/completed") return;
    const item = params.item;
    if (!isObject(item) || typeof item.id !== "string") throw lost("item");
    const complete = method === "item/completed";
    // Only projected items need duplicate tracking. Cards own their completions (DMN-2115).
    if (item.type === "agentMessage") {
      const fresh = complete ? this.cards.completeMessage(item.id) : !this.cards.hasCompleted(item.id);
      if (!fresh) return;
      if (complete && typeof item.text !== "string") throw lost("message");
      this.turn.emit({
        type: complete ? "message_end" : "message_start",
        message: {
          role: "assistant",
          provider: "codex",
          responseId: item.id,
          timestamp: Date.now(),
          content: complete ? [{ type: "text", text: String(item.text) }] : [],
          stopReason: complete ? "stop" : "pending",
        },
      });
    } else if (
      item.type === "commandExecution" ||
      item.type === "fileChange" ||
      item.type === "mcpToolCall" ||
      item.type === "collabAgentToolCall" ||
      item.type === "webSearch"
    ) {
      const name = typeof item.tool === "string" ? item.tool : item.type;
      this.cards.announce(
        item.id,
        name,
        item.type === "commandExecution" && typeof item.command === "string" ? item.command : undefined,
      );
      if (complete) {
        const { status } = item;
        const outcome =
          status === "failed" || status === "interrupted" || status === "declined"
            ? status
            : status === "completed" || item.type === "webSearch"
              ? "completed"
              : "unknown";
        this.cards.finish(
          item.id,
          outcome,
          item.type === "commandExecution" && typeof item.aggregatedOutput === "string"
            ? item.aggregatedOutput
            : undefined,
        );
      }
    }
  }
}

function reject(rpc: Call, id: string | number) {
  rpc.send({ id, error: { code: -32601, message: "No active handler for this request." } });
}

export async function openCodex(options: NativeOptions, resume: string | undefined, publish: Publish) {
  let active: Running | undefined;
  // The notification may arrive before thread/start returns the id. Retain one observation per process.
  let startup: Readonly<{ readyFor?: string }> = {};
  const rpc: Call = requests(
    { ...options, command: [...options.command, "app-server", "--listen", "stdio://"] },
    (frame) => {
      if (
        options.bridge &&
        frame.id === undefined &&
        frame.method === "mcpServer/startupStatus/updated" &&
        frame.params.name === "omfp"
      ) {
        const { threadId, status } = frame.params;
        startup =
          status === "ready" && typeof threadId === "string" && threadId.length <= 256
            ? Object.freeze({ readyFor: threadId })
            : {};
        return;
      }
      if (active) active.receive(frame);
      else if (frame.id !== undefined) reject(rpc, frame.id);
    },
  );
  void rpc.closed.then(() => active?.end("lost"));
  const check = admission(
    "codex",
    options,
    async () => (await rpc.ask("account/read", { refreshToken: false })).account,
  );
  const questions = new Approvals(check, publish);
  const full = options.access === "full";
  const policy = full ? "never" : "on-request";
  let id: string;
  let compact: boolean;
  let activeModel: string | undefined = options.model;
  let activeEffort: string | undefined;
  let models: readonly AvailableModel[] = [];
  try {
    const hello = await rpc.ask("initialize", {
      clientInfo: { name: "omfp", title: "OMFP", version: "1" },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });
    rpc.send({ method: "initialized" });
    // Both optimizations are stable in the 0.180 protocol. Unknown builds get the basic requests.
    // The version selects the wire shape only. It cannot authorize a prompt or establish readiness.
    const version = typeof hello.userAgent === "string" && /^omfp\/0\.(\d{1,4})\.\d+(?:\s|$)/.exec(hello.userAgent);
    compact = !!version && Number(version[1]) >= 180;
    const config: Record<string, unknown> = {
      ...(options.bridge && { mcp_servers: { omfp: { ...options.bridge, required: true, enabled: true } } }),
      ...(options.thinkingLevel && { model_reasoning_effort: options.thinkingLevel }),
    };
    const info = await check(() =>
      rpc.ask(resume ? "thread/resume" : "thread/start", {
        ...(resume ? { threadId: resume, ...(compact && { excludeTurns: true }) } : {}),
        cwd: options.cwd,
        approvalPolicy: policy,
        sandbox: full ? "danger-full-access" : "workspace-write",
        ...(Object.keys(config).length > 0 && { config }),
        ...(options.model ? { model: options.model } : {}),
      }),
    );
    const thread = info.thread;
    if (
      !isObject(thread) ||
      typeof thread.id !== "string" ||
      !thread.id ||
      thread.id.length > 256 ||
      (resume !== undefined && thread.id !== resume) ||
      info.cwd !== options.cwd ||
      (thread.cwd !== undefined && thread.cwd !== options.cwd)
    )
      throw new RpcFailure(
        "conflict",
        "Codex returned a different thread or folder. No prompt was sent. Restore the original profile and workspace.",
      );
    if (
      info.approvalPolicy !== policy ||
      !isObject(info.sandbox) ||
      info.sandbox.type !== (full ? "dangerFullAccess" : "workspaceWrite")
    )
      throw new RpcFailure(
        "unsupported",
        "Codex could not apply the requested access. No prompt was sent. Check the managed settings or use another profile.",
      );
    id = thread.id;
    if (typeof info.model === "string" && info.model.trim()) activeModel = info.model.trim();
    else if (typeof thread.model === "string" && thread.model.trim()) activeModel = thread.model.trim();
    if (typeof info.reasoningEffort === "string" && info.reasoningEffort.trim())
      activeEffort = info.reasoningEffort.trim();
    else if (typeof thread.reasoningEffort === "string" && thread.reasoningEffort.trim())
      activeEffort = thread.reasoningEffort.trim();
    const listed = await rpc.ask("model/list", {}).catch(() => undefined);
    models = codexModels(listed?.data, activeModel === undefined ? {} : { model: activeModel });
    activeModel ??= models.find((model) => model.isDefault)?.id;
  } catch (error) {
    const resources = new NativeResources();
    resources.defer("Codex", rpc.close);
    return resources.failed(error);
  }
  const levels = () => inUse(models, activeModel)?.thinkingLevels ?? [];
  const running = inUse(models, activeModel);
  let currentLevel =
    running &&
    levelFor(
      running,
      [activeEffort, options.thinkingLevel].find((level) => level !== undefined && levels().includes(level)),
    );
  // Sent with every turn once chosen: a turn's override also holds for the ones after it.
  let overrideEffort =
    options.thinkingLevel !== undefined && levels().includes(options.thinkingLevel) ? options.thinkingLevel : undefined;
  let overrideModel: string | undefined;
  const current = (): ModelChoiceState => ({
    model: activeModel
      ? {
          provider: "codex",
          id: activeModel,
          name: models.find((model) => model.id === activeModel)?.name ?? activeModel,
        }
      : null,
    thinkingLevel: currentLevel ?? "",
  });
  const choices: NativeChoices | undefined =
    models.length === 0
      ? undefined
      : {
          list: () => models,
          current,
          setModel({ modelId, thinkingLevel }) {
            activeModel = modelId;
            overrideModel = modelId;
            currentLevel = thinkingLevel;
            overrideEffort = thinkingLevel;
            return current();
          },
          ...(models.some((model) => model.thinkingLevels?.length) && {
            thinking: {
              levels,
              set(level: string) {
                if (!levels().includes(level)) throw unknownLevel(level, levels());
                currentLevel = level;
                overrideEffort = level;
                return current();
              },
            },
          }),
        };

  async function send<T>(signal: AbortSignal, dispatch: () => T) {
    if (!options.bridge) return check(dispatch, signal);
    let observed: typeof startup | undefined;
    await requireTools(
      "codex",
      signal,
      async () => {
        // Versions without a name filter list all the thread's servers. Never infer readiness from a partial list.
        const list = await rpc.ask("mcpServerStatus/list", {
          threadId: id,
          ...(compact ? { serverName: "omfp", limit: 2 } : { limit: 1024 }),
        });
        return list.nextCursor == null ? list.data : undefined;
      },
      () => {
        observed = startup;
        return observed.readyFor === id;
      },
    );
    return check(() => {
      if (startup !== observed)
        throw new RpcFailure(
          "conflict",
          "Codex changed the OMFP tools before dispatch. Nothing was sent. Check the bridge and retry.",
        );
      return dispatch();
    }, signal);
  }

  return {
    id,
    ...(choices === undefined ? {} : { choices }),
    close: rpc.close,
    async run(input: Message, turn: Turn) {
      const running = new Running(rpc, id, full, turn, questions);
      try {
        await send(turn.signal, () => {
          active = running;
          return rpc.ask(
            "turn/start",
            {
              threadId: id,
              input: inputs(input),
              ...(overrideModel !== undefined ? { model: overrideModel } : {}),
              ...(overrideEffort !== undefined ? { effort: overrideEffort } : {}),
            },
            undefined,
            (receipt) => running.start(receipt, options.waitForDelivery),
          );
        });
        const status = await running.done.promise;
        if (status === "lost") throw lost("turn completion");
        if (status === "failed" || (status === "interrupted" && !turn.signal.aborted))
          turn.emit({
            type: "message_end",
            message: {
              role: "assistant",
              content: [],
              stopReason: "error",
              timestamp: Date.now(),
              errorMessage:
                "Codex stopped before finishing this turn. Check the native thread and its sign-in before continuing.",
            },
          });
      } finally {
        active = undefined;
        questions.clear();
        await running.close(options.waitForDelivery);
      }
    },
    async steer(input: Message, signal: AbortSignal) {
      const expectedTurnId = active?.id;
      if (!expectedTurnId) throw new RpcFailure("conflict", "No active Codex turn. Send the message as a new prompt.");
      const result = await send(signal, () => {
        if (active?.id !== expectedTurnId)
          throw new RpcFailure("conflict", "The Codex turn ended before steering. Send a new prompt.");
        return rpc.ask("turn/steer", { threadId: id, input: inputs(input), expectedTurnId });
      });
      if (result.turnId !== expectedTurnId) throw lost("steer");
    },
    answer: questions.answer,
  };
}
