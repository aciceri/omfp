#!/usr/bin/env bun
// DMN-1796, DMN-1797. A single stdio peer per ACP prompt. It knows no account and never contacts a provider.
import { decode, isObject } from "@omfp/core";
import { connectTools } from "./tool-client.ts";

const server = decode.exact(
  decode.struct({
    name: decode.oneOf(["omfp"]),
    command: decode.str,
    args: decode.bounded(decode.str, 1, 1),
    env: decode.bounded(decode.exact(decode.struct({ name: decode.str, value: decode.str })), 2, 2),
  }),
);
let tools: Awaited<ReturnType<typeof connectTools>>;

const [variant, ...args] = process.argv[2] === "acp" ? ["normal", ...process.argv.slice(2)] : process.argv.slice(2);
const home = process.env.GEMINI_HOME;
if (
  !home ||
  home !== `${process.env.HOME}/.gemini` ||
  process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1" ||
  process.env.AGY_ACP_FORCE_FILE_STORAGE !== "1" ||
  process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true" ||
  JSON.stringify(args) !==
    JSON.stringify(["acp", "--gemini-dir", home, "--app-data-dir", "antigravity-acp", "--disable-telemetry"])
)
  throw new Error("The agent needs its own file store, fixed CLI version and ordinary permission checks.");
const sessionId = "ag-native";
const send = (packet: object) => console.log(JSON.stringify({ jsonrpc: "2.0", ...packet }));
const update = (update: object, target = sessionId) =>
  send({ method: "session/update", params: { sessionId: target, update } });
const chunk = (text: string, target?: string) =>
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }, target);
let prompt: unknown;
let request = "";
let opened = "";
let cancelled = false;
let thoughtLevel = "high";
let model = "neon";
/** The levels depend on the model, and an orchestrator has none, as the installed CLI reports it. */
const levelsOf: Record<string, readonly string[]> = {
  neon: ["low", "medium", "high", "xhigh"],
  carbon: ["low", "medium", "high"],
  orchestrator: [],
};
const levels = () => levelsOf[model] ?? [];
const configOptions = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: model,
    options: [
      { value: "neon", name: "Gemini Neon" },
      { value: "carbon", name: "Gemini Carbon" },
      { value: "orchestrator", name: "Orchestrator" },
    ],
  },
  ...(levels().length > 0
    ? [
        {
          id: "thought_level",
          name: "Thinking Level",
          category: "thought_level",
          type: "select",
          currentValue: thoughtLevel,
          options: levels().map((value) => ({ value, name: value })),
        },
      ]
    : []),
];
const done = (stopReason = "end_turn") => send({ id: prompt, result: { stopReason } });
function ask(index: number) {
  // The integer and its spelling name different requests.
  const number = Math.floor(index / 2);
  send({ method: "session/request_permission", id: index % 2 ? String(number) : number, params: { sessionId } });
}
let answered = 0;
for await (const line of console) {
  const frame: unknown = JSON.parse(line);
  if (!isObject(frame) || frame.jsonrpc !== "2.0") throw new Error("ACP requires JSON-RPC 2.0.");
  const params = isObject(frame.params) ? frame.params : {};
  const result = (value: object) => send({ id: frame.id, result: value });
  const fail = (code: number) => send({ id: frame.id, error: { code, message: "private-provider-details" } });
  if (request.startsWith("many questions") && isObject(frame.result) && isObject(frame.result.outcome)) {
    if (frame.result.outcome.outcome !== "cancelled") throw new Error("An incomplete permission cannot be granted.");
    if (++answered < 4200) ask(answered);
    else if (answered === 4200 && request.endsWith("duplicate")) ask(0);
    else {
      chunk(`answered ${answered}`);
      done();
    }
    continue;
  }
  if (frame.id === "question" && isObject(frame.result) && isObject(frame.result.outcome)) {
    const { optionId, outcome } = frame.result.outcome;
    if (request === "stop") {
      cancelled = outcome === "cancelled";
      continue;
    }
    chunk(outcome === "selected" ? String(optionId) : "cancelled");
    done();
    continue;
  }
  switch (frame.method) {
    case "initialize":
      if (params.protocolVersion !== 1) throw new Error("Unexpected ACP protocol.");
      send({
        id: frame.id,
        ...(variant === "wire" && { jsonrpc: "1.0" }),
        result: {
          protocolVersion: variant === "version" ? 9 : 1,
          agentInfo: { name: "Antigravity ACP Server", version: "1.6.3" },
          agentCapabilities: {
            sessionCapabilities: variant === "old" ? {} : { resume: {} },
            promptCapabilities: { image: variant !== "text-only" },
          },
        },
      });
      break;
    case "session/new":
    case "session/resume":
      if (opened || params.cwd !== process.cwd() || !Array.isArray(params.mcpServers) || params.mcpServers.length > 1)
        throw new Error("Wrong project or too many servers.");
      opened = frame.method === "session/new" ? "new" : "resume";
      if (params.mcpServers.length && !(opened === "resume" && variant === "missing")) {
        const { command, args, env } = server(params.mcpServers[0]);
        tools = await connectTools({
          omfp: { command, args, env: Object.fromEntries(env.map(({ name, value }) => [name, value])) },
        });
      }
      if (variant === "login") fail(-32000);
      else if (opened === "resume" && params.sessionId !== sessionId) fail(-32002);
      else
        result({
          ...(opened === "new" || variant === "other"
            ? { sessionId: variant === "other" ? "another" : sessionId }
            : {}),
          ...(variant !== "mode-absent" && { modes: { currentModeId: variant === "mode" ? "auto" : "default" } }),
          ...(variant !== "no-effort" && { configOptions: configOptions() }),
        });
      break;
    case "session/set_config_option":
      if (params.sessionId !== sessionId || typeof params.value !== "string")
        throw new Error("Unexpected config option.");
      if (params.configId === "model") {
        if (variant === "reject-model" || !levelsOf[params.value]) {
          fail(-32602);
          break;
        }
        model = params.value;
        if (!levels().includes(thoughtLevel)) thoughtLevel = "high";
        result({ configOptions: configOptions() });
        break;
      }
      if (params.configId !== "thought_level" || !levels().includes(params.value))
        throw new Error("Unexpected config option.");
      if (variant === "reject-effort") fail(-32602);
      else {
        thoughtLevel = params.value;
        result({ configOptions: configOptions() });
      }
      break;
    case "session/prompt": {
      if (!opened || prompt || params.sessionId !== sessionId || !Array.isArray(params.prompt))
        throw new Error("A prompt belongs to exactly one connection.");
      prompt = frame.id;
      const text: unknown = params.prompt[0];
      if (!isObject(text) || typeof text.text !== "string") throw new Error("The first block should hold the prompt.");
      request = text.text;
      if (request === "no-receipt") break;
      if (request.startsWith("many questions")) {
        chunk("working");
        ask(0);
        break;
      }
      if (request === "long output") {
        for (let i = 0; i < 5; ++i) chunk(String(i).repeat(600_000));
        done();
        break;
      }
      if (request === "wait") {
        chunk("working");
        break;
      }
      if (request === "Run the project checks and report any failures.") {
        const kinds = ["read", "execute", "edit", "other"] as const;
        for (let i = 0; i < 25; i++) {
          update({
            sessionUpdate: "tool_call",
            toolCallId: `tool-${i}`,
            kind: kinds[i % kinds.length],
            status: i === 24 ? "failed" : "completed",
          });
        }
        chunk("One check failed. The remaining checks passed.");
        done();
        break;
      }
      if (request === "model?") {
        chunk(`model=${model} effort=${levels().length > 0 ? thoughtLevel : "none"}`);
        done();
        break;
      }
      if (request === "effort?") {
        chunk(`effort=${thoughtLevel}`);
        done();
        break;
      }
      if (request.startsWith("tool:")) {
        // Stdio can beat the ACP tool announcement on the other pipe.
        chunk(tools ? await tools.invoke(request.slice(5)) : "absent");
        done();
      } else if (request === "inspect-mcp" || request === "another-mcp") {
        const toolCall = {
          sessionUpdate: "tool_call",
          toolCallId: "catalog",
          name: "call_mcp_tool",
          kind: "execute",
          rawInput: {
            ServerName: request === "inspect-mcp" ? "omfp" : "other",
            ToolName: "omfp_catalog",
            Arguments: { private: "private-input" },
          },
        };
        update(toolCall);
        send({
          id: "question",
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall,
            options: [
              { optionId: "one", kind: "allow_once" },
              { optionId: "no", kind: "reject_once" },
            ],
          },
        });
      } else if (request === "refuse") fail(-32602);
      else if (request === "empty") done();
      else if (request.startsWith("failed-tool-")) {
        const call = {
          sessionUpdate: "tool_call",
          toolCallId: "file",
          kind: "read",
          rawInput: { text: "private-input" },
        };
        const failure = {
          sessionUpdate: "tool_call_update",
          toolCallId: "file",
          status: "failed",
          rawOutput: "private-result",
        };
        chunk("Preparing a report");
        update(call);
        update(failure);
        if (request === "failed-tool-recovered") chunk("I used the supplied text instead.");
        if (request === "failed-tool-blank") chunk(" \n\t");
        update(failure);
        update({ ...failure, toolCallId: "absent" });
        update({ ...call, toolCallId: "next", status: "completed" });
        done();
      } else if (request === "bad") done("unknown");
      else if (request === "moved") update({ sessionUpdate: "current_mode_update", currentModeId: "auto" });
      else if (request === "die") process.exit(1);
      else if (request === "follow" || request.startsWith("[omfp]")) {
        chunk(`${opened} reply`);
        done();
      } else if (request === "native-agent" || request === "report" || request === "image") {
        const image: unknown = params.prompt[1];
        if (
          request === "image" &&
          (!isObject(image) || image.type !== "image" || image.data !== "YWJj" || image.mimeType !== "image/png")
        )
          throw new Error("Missing image.");
        chunk("wrong-session", "other");
        if (request !== "native-agent") {
          chunk(opened);
          chunk(" reply");
        }
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tool",
          title: "private-title",
          kind: "read",
          rawInput: { private: "private-input" },
        });
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "tool",
          status: "completed",
          rawOutput: "private-result",
        });
        if (request === "native-agent") chunk("started");
        done();
        chunk("late reply");
      } else {
        const allow = { optionId: "one", kind: "allow_once", name: "Allow once" };
        const deny = { optionId: "no", kind: "reject_once", name: "Reject once" };
        const always = { optionId: "forever", kind: "allow_always", name: "Allow always" };
        const options =
          request === "only-always"
            ? [always]
            : request === "ambiguous"
              ? [allow, { ...allow, optionId: "two" }]
              : request === "collision"
                ? [allow, { ...deny, optionId: allow.optionId }]
                : [always, deny, allow];
        send({
          method: "session/request_permission",
          id: "question",
          params: {
            sessionId: request === "foreign" ? "other" : sessionId,
            toolCall: {
              kind: "execute",
              toolCallId: request === "form" ? "interaction_question" : "shell",
              title: "Run command?",
              rawInput:
                request === "obscure"
                  ? {}
                  : { CommandLine: "echo reviewed", Cwd: "/project", private: "private-input" },
            },
            options,
          },
        });
      }
      break;
    }
    case "session/cancel":
      if (params.sessionId !== sessionId || frame.id !== undefined || (request !== "wait" && !cancelled))
        throw new Error("Cancel must first retire this session's approval.");
      done("cancelled");
      break;
    default:
      throw new Error("The adapter must not authenticate, switch modes or silently replace a session.");
  }
}
await tools?.close();
