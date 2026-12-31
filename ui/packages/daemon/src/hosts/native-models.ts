/**
 * Asks one installed CLI for its account's models, then exits (DMN-2050). It opens no thread and sends no prompt.
 * The input is a line of JSON on stdin and the answer one on stdout. A failure is only an exit code: what the CLI
 * said may hold private details.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isObject } from "@omfp/core";
import type { AvailableModel } from "@omfp/protocol";
import {
  type AcpSelect,
  acpChoices,
  antigravityModel,
  claudeModels,
  claudeSettings,
  codexModels,
} from "../native/catalog.ts";
import type { ModelsRequest } from "../native/models.ts";
import { requests } from "../native/requests.ts";

type Request = Omit<ModelsRequest, "env"> & { readonly env: Readonly<Record<string, string>> };
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

async function claude({ sdk, command, cwd, env, model }: Request): Promise<AvailableModel[]> {
  if (!sdk) throw new Error("no SDK");
  const loaded: unknown = await import(pathToFileURL(sdk).href);
  if (!isObject(loaded) || typeof loaded.query !== "function") throw new Error("no query");
  const done = Promise.withResolvers<void>();
  // An open input without a message: the CLI starts, answers its control requests and never runs a turn.
  const silent: AsyncIterable<never> = {
    [Symbol.asyncIterator]: () => ({
      next: () => done.promise.then(() => ({ done: true, value: undefined })),
    }),
  };
  const query: unknown = loaded.query({
    prompt: silent,
    options: {
      cwd,
      env: { ...env },
      pathToClaudeCodeExecutable: command[0],
      permissionMode: "default",
      sessionId: crypto.randomUUID(),
      persistSession: false,
      settingSources: ["user", "project", "local"],
      ...(model && { model }),
    },
  });
  if (!isObject(query) || typeof query.initializationResult !== "function") throw new Error("no session");
  const init: unknown = await query.initializationResult();
  const settings: unknown = typeof query.getSettings === "function" ? await query.getSettings() : undefined;
  done.resolve();
  return claudeModels(isObject(init) ? init.models : undefined, claudeSettings(settings));
}

async function codex({ command, cwd, env, model }: Request): Promise<AvailableModel[]> {
  const rpc = requests({ command: [...command, "app-server", "--listen", "stdio://"], cwd, env }, () => {});
  try {
    await rpc.ask("initialize", {
      clientInfo: { name: "omfp", title: "OMFP", version: "1" },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });
    rpc.send({ method: "initialized" });
    const [listed, read] = await Promise.all([
      rpc.ask("model/list", {}, 20_000),
      rpc.ask("config/read", { cwd }).catch(() => undefined),
    ]);
    const config = isObject(read?.config) ? read.config : {};
    const chosen = model ?? text(config.model);
    const effort = text(config.model_reasoning_effort);
    return codexModels(listed.data, { ...(chosen && { model: chosen }), ...(effort && { effort }) });
  } finally {
    await rpc.close();
  }
}

/** ACP describes the reasoning levels of the selected model only, so each one is selected in turn. */
async function antigravity({ command, env }: Request): Promise<AvailableModel[]> {
  // Its history lists a session under its folder. A folder of its own keeps this one away from the project.
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "omfp-models-")));
  const rpc = requests(
    {
      command: [
        ...command,
        "acp",
        "--gemini-dir",
        env.GEMINI_HOME ?? "",
        "--app-data-dir",
        "antigravity-acp",
        "--disable-telemetry",
      ],
      cwd,
      env,
    },
    () => {},
    "jsonrpc",
  );
  try {
    const hello = await rpc.ask("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "omfp", version: "1" },
    });
    const session = await rpc.ask("session/new", { cwd, mcpServers: [] }, 30_000);
    const { sessionId } = session;
    const first = acpChoices(session.configOptions);
    if (typeof sessionId !== "string" || !first.model) return [];
    const { model } = first;
    const thoughts = new Map<string, AcpSelect | undefined>();
    for (const { value } of model.options) {
      if (value === model.current) {
        thoughts.set(value, first.thought);
        continue;
      }
      const updated = await rpc
        .ask("session/set_config_option", { sessionId, configId: model.configId, value }, 15_000)
        .catch(() => undefined);
      const choices = acpChoices(updated?.configOptions);
      // A model this account cannot select is not offered.
      if (choices.model?.current === value) thoughts.set(value, choices.thought);
    }
    const caps = isObject(hello.agentCapabilities) ? hello.agentCapabilities.sessionCapabilities : undefined;
    if (isObject(caps) && isObject(caps.close)) await rpc.ask("session/close", { sessionId }).catch(() => undefined);
    return model.options
      .filter(({ value }) => thoughts.has(value))
      .map((option) => antigravityModel(option, thoughts.get(option.value), option.value === model.current));
  } finally {
    await rpc.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}

const read = { claude, codex, antigravity };
const input: Omit<ModelsRequest, "env"> = JSON.parse(await Bun.stdin.text());
const env = Object.fromEntries(
  Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined),
);
try {
  const models = await read[input.kind]({ ...input, env });
  await Bun.write(Bun.stdout, `${JSON.stringify({ models })}\n`);
  process.exit(0);
} catch {
  process.exit(1);
}
