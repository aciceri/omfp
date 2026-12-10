// Automatic kernel-to-host deliveries against a real Pi session whose saved operator model cannot be restored.

import { expect, spyOn, test } from "bun:test";
import { fileURLToPath } from "node:url";
import {
  BACKGROUND_ENDED,
  BACKGROUND_NOTICE,
  type BackgroundEnded,
  type BackgroundNotice,
} from "../../src/features/jobs/contract.ts";
import type { ThreadHostContext } from "../../src/pi/feature.ts";
import { backgroundFeature } from "../../src/pi/features/background.ts";
import {
  ModelHostMethods,
  models,
  STORED_CHOICE_METHOD,
  type StoredModelChoice,
} from "../../src/pi/features/models.ts";
import { type Delivery, SubagentHostMethods } from "../../src/pi/features/subagents/contract.ts";
import { subagentsFeature } from "../../src/pi/features/subagents.ts";
import { bindThreadSession, createThreadSession } from "../../src/pi/session.ts";
import { Endpoint } from "../../src/rpc.ts";
import { AgentTelemetry } from "../../src/telemetry/agent.ts";
import { PiSandbox } from "../thread/support.ts";

const SCRIPT = fileURLToPath(new URL("../threads/faux-ops.ts", import.meta.url));
const STORED = { provider: "removed-local", modelId: "private-model", thinkingLevel: null } satisfies StoredModelChoice;
const DELIVERIES = [
  [SubagentHostMethods.deliver, { text: "Child result", details: {} } satisfies Delivery],
  [
    BACKGROUND_ENDED,
    {
      jobId: "finished-job",
      command: "echo result",
      state: "completed",
      exitCode: 0,
      signal: null,
      omittedLines: 0,
      output: "result",
    } satisfies BackgroundEnded,
  ],
  [
    BACKGROUND_NOTICE,
    { jobId: "running-job", command: "echo progress", lines: ["progress"], stopped: false } satisfies BackgroundNotice,
  ],
] as const;

// spec: DMN-1693
test("automatic deliveries cannot wake a thread whose saved operator model is unavailable", async () => {
  const sandbox = new PiSandbox();
  const kernel: Endpoint = new Endpoint({ postMessage: (message) => queueMicrotask(() => endpoint.receive(message)) });
  const endpoint: Endpoint = new Endpoint({ postMessage: (message) => queueMicrotask(() => kernel.receive(message)) });
  try {
    const init = { ...sandbox.init(SCRIPT), tools: [], retry: { enabled: false } };
    const host: ThreadHostContext = {
      init,
      endpoint,
      emit: () => {},
      callKernel: async (method) => {
        if (method !== STORED_CHOICE_METHOD) throw new Error(`unexpected kernel call: ${method}`);
        return STORED;
      },
      session: () => session,
      telemetry: new AgentTelemetry(
        init,
        () => undefined,
        () => [],
      ),
    };
    const features = [models, subagentsFeature, backgroundFeature];
    const { session } = await createThreadSession(host, features);
    const stream = spyOn(session.modelRuntime, "streamSimple");
    try {
      await bindThreadSession(session, () => {});
      // Seed history and verify the default is a usable model that would otherwise receive it.
      await session.prompt("existing context");
      expect(stream).toHaveBeenCalled();
      const fallbackProvider = session.model?.provider;
      expect(fallbackProvider).toBe("faux");
      stream.mockClear();

      for (const feature of features) await feature.attach?.(host);
      expect(await kernel.call(ModelHostMethods.current, null)).toMatchObject({ model: null });
      const history = [...session.messages];
      let turns = 0;
      session.subscribe((event) => {
        if (event.type === "agent_start") turns++;
      });
      for (const [method, payload] of DELIVERIES) {
        await expect(kernel.call(method, payload)).rejects.toMatchObject({
          code: "omp_error",
          message: expect.stringContaining(`${STORED.provider}/${STORED.modelId}`),
        });
      }
      // A delivery can answer before Pi finishes the resulting turn; check once Pi has settled.
      await session.waitForIdle();
      expect(turns).toBe(0);
      expect(session.messages).toEqual(history);
      expect(stream).not.toHaveBeenCalled();

      // Bypass the host RPCs. Pi may reject or record a local error, but must not route to the fallback.
      await session
        .sendCustomMessage(
          { customType: "test-delivery", content: "Direct delivery", display: true },
          { triggerTurn: true },
        )
        .catch(() => undefined);
      expect(stream.mock.calls.some(([model]) => model.provider === fallbackProvider)).toBe(false);
    } finally {
      await session.abort();
      stream.mockRestore();
      session.dispose();
    }
  } finally {
    kernel.close();
    endpoint.close();
    sandbox.dispose();
  }
});
