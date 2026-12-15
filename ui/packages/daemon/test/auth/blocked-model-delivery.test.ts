// Automatic kernel-to-host deliveries against a real Pi session whose saved model cannot be restored.

import { expect, spyOn, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  BACKGROUND_ENDED,
  BACKGROUND_NOTICE,
  type BackgroundEnded,
  type BackgroundNotice,
  JOB_MESSAGE,
} from "../../src/features/jobs/contract.ts";
import type { ThreadHostContext } from "../../src/pi/feature.ts";
import { backgroundFeature } from "../../src/pi/features/background.ts";
import { MODEL_APPLIED_NOTICE, ModelHostMethods, models, STORED_CHOICE_METHOD } from "../../src/pi/features/models.ts";
import { type Delivery, SubagentHostMethods } from "../../src/pi/features/subagents/contract.ts";
import { subagentsFeature } from "../../src/pi/features/subagents.ts";
import { bindThreadSession, createThreadSession } from "../../src/pi/session.ts";
import { Endpoint } from "../../src/rpc.ts";
import { AgentTelemetry } from "../../src/telemetry/agent.ts";
import { PiSandbox } from "../thread/support.ts";

const SCRIPT = fileURLToPath(new URL("../threads/faux-ops.ts", import.meta.url));
const JOB_END = {
  jobId: "finished-job",
  command: "echo result",
  state: "completed",
  exitCode: 0,
  signal: null,
  omittedLines: 0,
  output: "result",
} satisfies BackgroundEnded;
const REJECTED_DELIVERIES = [
  [SubagentHostMethods.deliver, { text: "Child result", details: {} } satisfies Delivery],
  [
    BACKGROUND_NOTICE,
    { jobId: "running-job", command: "echo progress", lines: ["progress"], stopped: false } satisfies BackgroundNotice,
  ],
] as const;

// spec: DMN-1693, DMN-1694, DMN-1695, DMN-1707, DMN-1699, DMN-1700
test.each([
  { provider: "removed-local", modelId: "private-model", thinkingLevel: "high" },
  { provider: "radius", modelId: "balanced", thinkingLevel: "high" },
] as const)(
  "a blocked $provider thread buffers job ends until its replacement model is saved and restores saved thinking",
  async (stored) => {
    const sandbox = new PiSandbox();
    const kernel: Endpoint = new Endpoint({
      postMessage: (message) => queueMicrotask(() => endpoint.receive(message)),
    });
    const endpoint: Endpoint = new Endpoint({
      postMessage: (message) => queueMicrotask(() => kernel.receive(message)),
    });
    try {
      const init = { ...sandbox.init(SCRIPT), tools: [], retry: { enabled: false } };
      const host: ThreadHostContext = {
        init,
        endpoint,
        emit: () => {},
        callKernel: async (method) => {
          if (method !== STORED_CHOICE_METHOD) throw new Error(`unexpected kernel call: ${method}`);
          return stored;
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
        const blockedState = await kernel.call(ModelHostMethods.current, null);
        expect(blockedState).toMatchObject({ model: null });
        const history = [...session.messages];
        let turns = 0;
        session.subscribe((event) => {
          if (event.type === "agent_start") turns++;
        });
        const blocked = { code: "omp_error", message: expect.stringContaining(`${stored.provider}/${stored.modelId}`) };
        expect(await kernel.call(BACKGROUND_ENDED, JOB_END)).toBeNull();
        for (const [method, payload] of REJECTED_DELIVERIES) {
          await expect(kernel.call(method, payload)).rejects.toMatchObject(blocked);
        }
        await expect(kernel.call(ModelHostMethods.setThinking, { level: "low" })).rejects.toMatchObject(blocked);
        expect(await kernel.call(ModelHostMethods.current, null)).toEqual(blockedState);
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
        await session.waitForIdle();
        expect(stream.mock.calls.some(([model]) => model.provider === fallbackProvider)).toBe(false);
        turns = 0;
        stream.mockClear();
        const historyBeforeRecovery = [...session.messages];

        const replacement = { provider: "replacement-faux", modelId: "reasoning-model" };
        const faux = fauxProvider({
          provider: replacement.provider,
          models: [{ id: replacement.modelId, name: "Reasoning model", reasoning: true }],
        });
        faux.setResponses([fauxAssistantMessage("Received the job result.")]);
        session.modelRuntime.registerNativeProvider(faux.provider);
        expect(await kernel.call(ModelHostMethods.set, replacement)).toMatchObject({
          model: { provider: replacement.provider, id: replacement.modelId },
          thinkingLevel: "high",
        });
        expect(session.thinkingLevel).toBe("high");
        const laterEnd = { ...JOB_END, jobId: "later-job", command: "echo later", output: "later" };
        // A completion arriving after the worker applies the model still waits for the kernel to save it.
        expect(await kernel.call(BACKGROUND_ENDED, laterEnd)).toBeNull();
        await session.waitForIdle();
        expect(turns).toBe(0);
        expect(session.messages).toEqual(historyBeforeRecovery);
        expect(stream).not.toHaveBeenCalled();

        // Simulate the kernel acknowledging persistence. A subsequent RPC drains the notice before waiting for Pi.
        kernel.notify(MODEL_APPLIED_NOTICE, null);
        await kernel.call(ModelHostMethods.current, null);
        await session.waitForIdle();
        expect(turns).toBe(1);
        expect(stream).toHaveBeenCalledTimes(1);
        expect(stream.mock.calls[0]?.[0]).toMatchObject({ provider: replacement.provider, id: replacement.modelId });
        const jobMessages = () =>
          session.messages.filter((message) => message.role === "custom" && message.customType === JOB_MESSAGE);
        expect(jobMessages()).toEqual([
          expect.objectContaining({
            details: { jobs: [JOB_END, laterEnd] },
            content: [
              {
                type: "text",
                text:
                  "Background job finished-job exited with code 0: echo result\nresult\n\n" +
                  "Background job later-job exited with code 0: echo later\nlater",
              },
            ],
          }),
        ]);

        kernel.notify(MODEL_APPLIED_NOTICE, null);
        await kernel.call(ModelHostMethods.current, null);
        await session.waitForIdle();
        expect(jobMessages()).toHaveLength(1);
        expect(turns).toBe(1);
        expect(stream).toHaveBeenCalledTimes(1);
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
  },
);
