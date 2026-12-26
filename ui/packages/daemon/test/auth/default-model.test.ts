/** Which model a new Pi thread starts with, from pi's own files in a temporary profile. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STORED_CHOICE_METHOD } from "../../src/agent/model-choice.ts";
import type { ModelChoice } from "../../src/contracts.ts";
import type { ThreadHostContext } from "../../src/pi/feature.ts";
import { models } from "../../src/pi/features/models.ts";
import { DEFAULT_MODEL } from "../../src/pi/models.ts";
import { createThreadSession } from "../../src/pi/session.ts";
import { Endpoint } from "../../src/rpc.ts";
import { AgentTelemetry } from "../../src/telemetry/agent.ts";
import { PiSandbox } from "../thread/support.ts";

let sandbox: PiSandbox;
let agentDir: string;

beforeEach(() => {
  sandbox = new PiSandbox();
  agentDir = sandbox.init("unused").agentDir;
  mkdirSync(agentDir, { recursive: true });
});

afterEach(() => {
  sandbox.dispose();
});

function write(file: string, value: unknown): void {
  writeFileSync(join(agentDir, file), JSON.stringify(value));
}

const key = (value: string) => ({ type: "api_key", key: value });

async function start(model: ModelChoice) {
  const init = { ...sandbox.init("unused"), model };
  const host: ThreadHostContext = {
    init,
    endpoint: new Endpoint({ postMessage: () => {} }),
    emit: () => {},
    callKernel: async (method) => {
      expect(method).toBe(STORED_CHOICE_METHOD);
      return null;
    },
    session: () => session,
    telemetry: new AgentTelemetry(
      init,
      () => undefined,
      () => [],
    ),
  };
  const { session } = await createThreadSession(host, [models]);
  await models.attach?.(host);
  return { session };
}

const FALLBACK: ModelChoice = { ...DEFAULT_MODEL, fallback: true };

// spec: DMN-2040
test("a new thread starts with the default model saved in pi's settings", async () => {
  write("auth.json", { anthropic: key("a"), zai: key("z") });
  write("settings.json", { defaultProvider: "zai", defaultModel: "glm-5.4" });
  const { session } = await start(FALLBACK);
  expect(session.model).toMatchObject({ provider: "zai", id: "glm-5.4" });
  session.dispose();
});

// spec: DMN-2040
test("without a saved default pi picks a model of the provider it is configured with", async () => {
  write("auth.json", { zai: key("z") });
  const { session } = await start(FALLBACK);
  expect(session.model?.provider).toBe("zai");
  session.dispose();
});

// spec: DMN-2040
test("a saved default pi cannot use gives way to a configured provider", async () => {
  write("auth.json", { zai: key("z") });
  write("settings.json", { defaultProvider: "google", defaultModel: "gemini-4-argon" });
  const { session } = await start(FALLBACK);
  expect(session.model?.provider).toBe("zai");
  session.dispose();
});

// spec: DMN-2040
test("--model wins over pi's settings, and without any login the fallback model stays", async () => {
  write("settings.json", { defaultProvider: "zai", defaultModel: "glm-5.4" });
  const none = await start(FALLBACK);
  expect(none.session.model).toMatchObject(DEFAULT_MODEL);
  none.session.dispose();
  write("auth.json", { zai: key("z") });
  const pinned = await start({ provider: "zai", id: "glm-5.3" });
  expect(pinned.session.model).toMatchObject({ provider: "zai", id: "glm-5.3" });
  pinned.session.dispose();
});
