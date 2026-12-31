// A deterministic app-server peer. Exercise the real child process, not a mocked call method (DMN-1731).
import { isObject } from "@omfp/core";
import { patchResponse } from "../swarm/repository.ts";
import { connectTools } from "./tool-client.ts";

let tools: Awaited<ReturnType<typeof connectTools>>;
const bridge = process.argv.find((arg) => arg.startsWith("startup-"));

const id = "thread-native";
let logins = 0;
let turnId = "",
  serial = 0;
function send(value: unknown) {
  console.log(JSON.stringify(value));
}
function event(method: string, fields: Record<string, unknown>) {
  send({ method, params: { threadId: id, turnId, ...fields } });
}
function finish(text: string, status = "completed") {
  const item = { type: "agentMessage", id: "message", text };
  event("item/started", { item });
  event("item/agentMessage/delta", { itemId: "message", delta: text });
  event("item/completed", { item });
  event("item/completed", { item });
  event("turn/completed", { turn: { id: turnId, status } });
}
let initialized = false;
let currentEffort = "medium";
let currentModel = "fixture";
const supportedEfforts = ["low", "medium", "high", "xhigh", "max"];
for await (const line of console) {
  const frame: unknown = JSON.parse(line);
  if (!isObject(frame)) throw new Error("Missing frame");
  const result = (value: unknown) => send({ id: frame.id, result: value });
  const params = isObject(frame.params) ? frame.params : {};
  if (frame.id === "permission" && isObject(frame.result)) {
    finish(String(frame.result.decision));
    continue;
  }
  switch (frame.method) {
    case "initialize":
      result({ userAgent: bridge ? "omfp/0.149.0 (linux)" : "omfp/0.180.0 (macos)" });
      break;
    case "initialized":
      initialized = true;
      break;
    case "account/read":
      logins++;
      if (tools && bridge === "startup-withdrawn")
        event("mcpServer/startupStatus/updated", { name: "omfp", status: "cancelled" });
      result({
        account: {
          type: "chatgpt",
          email:
            process.argv.includes("switch-on-approval") && logins > 2
              ? "another@example.invalid"
              : "approved@example.invalid",
          workspaceName: process.argv.includes("moved") && logins > 1 ? "Other" : "Studio",
        },
      });
      break;
    case "thread/resume":
    case "thread/start": {
      if (!initialized || (frame.method === "thread/resume" && params.threadId !== id))
        throw new Error("Wrong startup");
      if (frame.method === "thread/resume" && (bridge ? "excludeTurns" in params : params.excludeTurns !== true))
        throw new Error("Resume options did not match the advertised app-server.");
      const full = params.sandbox === "danger-full-access";
      if (typeof params.model === "string" && !process.argv.includes(params.model)) currentModel = params.model;
      if (isObject(params.config)) {
        if (isObject(params.config.mcp_servers)) tools = await connectTools(params.config.mcp_servers);
        if (typeof params.config.model_reasoning_effort === "string")
          currentEffort = params.config.model_reasoning_effort;
      }
      if (bridge && bridge !== "startup-absent")
        event("mcpServer/startupStatus/updated", {
          name: "omfp",
          status: "ready",
          threadId: bridge === "startup-other" ? "another" : id,
        });
      const wrong = process.argv.includes("wrong");
      result({
        thread: { id: wrong ? "other" : id, cwd: params.cwd, reasoningEffort: currentEffort },
        cwd: params.cwd,
        model: currentModel,
        modelProvider: "fixture",
        reasoningEffort: currentEffort,
        approvalPolicy: params.approvalPolicy,
        sandbox: { type: full && !process.argv.includes("downgrade") ? "dangerFullAccess" : "workspaceWrite" },
      });
      break;
    }
    case "config/read":
      result({ config: { model: null, model_reasoning_effort: null } });
      break;
    case "model/list":
      result({
        data: process.argv.includes("no-effort")
          ? []
          : [
              {
                id: "fixture",
                model: "fixture",
                displayName: "Fixture",
                isDefault: true,
                defaultReasoningEffort: "medium",
                supportedReasoningEfforts: supportedEfforts.map((reasoningEffort) => ({
                  reasoningEffort,
                  description: reasoningEffort,
                })),
              },
              {
                id: "fixture-mini",
                model: "fixture-mini",
                displayName: "Fixture Mini",
                description: "Fast and small.",
                isDefault: false,
                defaultReasoningEffort: "low",
                supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }],
              },
              { id: "fixture-review", model: "fixture-review", displayName: "Review", hidden: true },
            ],
      });
      break;
    case "mcpServerStatus/list": {
      if (!tools || params.threadId !== id || (bridge ? "serverName" in params : params.serverName !== "omfp"))
        throw new Error("Unexpected bridge");
      if (bridge) {
        if (serial > 0) event("mcpServer/startupStatus/updated", { name: "omfp", status: "failed" });
        const names = ["omfp_catalog", "omfp_call", "omfp_eval"];
        result({
          data: [
            {
              name: "omfp",
              ...(bridge === "startup-disabled" ? { runtimeStatus: "disabled" } : {}),
              serverInfo: { name: "omfp", version: bridge === "startup-unknown" ? "9" : "1" },
              tools: Object.fromEntries(
                names.map((name) => [name, { name: bridge === "startup-missing" ? "other" : name }]),
              ),
            },
          ],
          nextCursor: bridge === "startup-partial" ? "more" : null,
        });
        break;
      }
      result({
        data: [
          {
            name: "omfp",
            runtimeStatus: process.argv.includes("disabled") ? "disabled" : "connected",
            tools: { omfp_catalog: {}, omfp_call: {}, omfp_eval: {} },
          },
        ],
        nextCursor: null,
      });
      break;
    }
    case "turn/start": {
      const text = Array.isArray(params.input) && isObject(params.input[0]) ? params.input[0].text : undefined;
      if (params.threadId !== id || typeof text !== "string") throw new Error("Wrong thread or inputs");
      if (typeof params.effort === "string") currentEffort = params.effort;
      if (typeof params.model === "string") currentModel = params.model;
      if (text === "refuse") {
        send({ id: frame.id, error: { code: -32602, message: "sensitive diagnostic" } });
        break;
      }
      turnId = String(++serial);
      if (text === "early burst" || text === "refused burst" || text === "held burst") {
        for (let i = 0; i < 1200; ++i) {
          const item = { type: "agentMessage", id: `early-${i}`, text: String(i) };
          event("item/completed", { turnId: "stale", item: { ...item, text: "stale" } });
          event("item/completed", { item });
        }
        if (text === "refused burst") {
          send({ id: frame.id, error: { code: -32602, message: "refused" } });
          break;
        }
        result({ turn: { id: turnId, status: "inProgress" } });
        if (text !== "held burst") finish("accepted");
        break;
      }
      event("turn/completed", { turn: { id: "old", status: "completed" } });
      event("item/completed", {
        threadId: "another",
        item: { type: "agentMessage", id: "cross", text: "cross-thread" },
      });
      result({ turn: { id: turnId, status: "inProgress" } });
      if (text === "model?") {
        finish(`model=${currentModel} effort=${currentEffort}`);
        break;
      }
      if (text === "effort?") {
        finish(`effort=${currentEffort}`);
        break;
      }
      if (text.startsWith("tool:") && tools) {
        finish(await tools.invoke(text.slice(5)));
        break;
      }
      if (text === "hang") break;
      if (text === "open tools") {
        for (let i = 0; i < 256; ++i) event("item/started", { item: { type: "commandExecution", id: `open-${i}` } });
        break;
      }
      if (text === "long tools" || text === "long replies") {
        // A background task can outlive thousands of short commands. Some items have no start.
        const background = { type: "collabAgentToolCall", id: "background", tool: "spawnAgent" };
        event("item/started", { item: background });
        const first = { type: "agentMessage", id: "first", text: "working" };
        event("item/completed", { item: first });
        for (let i = 0; i < 8_300; ++i) {
          const id = `item-${i}`;
          const item =
            text === "long tools"
              ? { type: "commandExecution", id, status: "completed" }
              : { type: "agentMessage", id, text: "progress" };
          if (i % 2 === 0) event("item/started", { item });
          event("item/completed", { item });
          if (i % 500 === 0) event("item/completed", { item });
        }
        // Old duplicates and late deltas must stay dead even after a long run.
        event("item/agentMessage/delta", { itemId: "first", delta: "late" });
        event("item/completed", { item: first });
        if (text === "long tools") {
          const item = { type: "commandExecution", id: "item-0", status: "failed" };
          event("item/started", { item });
          event("item/completed", { item });
        }
        event("item/completed", { item: { ...background, status: "completed" } });
        finish("finished");
        break;
      }
      if (text === "lost") {
        process.exit(17);
        break;
      }
      if (text === "approve") {
        send({
          id: "permission",
          method: "item/commandExecution/requestApproval",
          params: { threadId: id, turnId, itemId: "i", command: "pwd" },
        });
        break;
      }
      if (text === "failed") {
        event("turn/completed", { turn: { id: turnId, status: "failed", error: { message: "sensitive diagnostic" } } });
        break;
      }
      if (text === "incomplete-tool") {
        event("item/started", { item: { type: "commandExecution", id: "missing", command: "pwd" } });
        event("turn/completed", { turn: { id: turnId, status: "completed" } });
        break;
      }
      if (text === "native-agent") {
        const item = {
          type: "collabAgentToolCall",
          id: "native-id",
          tool: "spawnAgent",
          receiverThreadIds: ["private-child"],
          senderThreadId: id,
          prompt: "private-agent-prompt",
          agentsStates: { "private-child": { status: "running", message: "private-child-text" } },
        };
        event("item/started", { item: { ...item, status: "inProgress" } });
        event("item/started", { item: { ...item, status: "inProgress" } });
        event("item/completed", { item: { ...item, status: "completed" } });
        event("item/completed", { item: { ...item, status: "completed" } });
        finish("started");
        break;
      }
      event("item/started", { item: { type: "commandExecution", id: "pwd", command: "pwd" } });
      event("item/completed", {
        item: { type: "commandExecution", id: "pwd", command: "pwd", status: "completed", aggregatedOutput: "ok" },
      });
      finish(patchResponse(process.cwd(), text) ?? `reply ${text}`);
      break;
    }
    case "turn/steer":
      if (params.expectedTurnId !== turnId) throw new Error("steering stale");
      result({ turnId });
      break;
    case "turn/interrupt":
      if (params.threadId !== id || params.turnId !== turnId) throw new Error("aborting wrong turn");
      {
        const watch = process.argv.find((arg) => /^watch-interrupt-\d+$/.test(arg));
        if (watch) await fetch(`http://127.0.0.1:${watch.slice("watch-interrupt-".length)}/`);
      }
      result({});
      event("turn/completed", { turn: { id: "previous", status: "interrupted" } });
      finish("interrupted", "interrupted");
      break;
    default:
      if (frame.id !== undefined) throw new Error("Unexpected request");
  }
}
await tools?.close();
