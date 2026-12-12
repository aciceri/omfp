/** Thinking levels of user-init models: validated declarations, then what pi offers and sends on loopback. */

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { createModelRuntime } from "../../src/pi/models.ts";
import { checkModelProvider } from "../../src/workspace/model-providers.ts";
import { FakeLlm } from "../fake-llm/server.ts";

const thinkingModel = {
  id: "example-thinker",
  reasoning: true,
  // `high` maps to a value of its own, so the request shows the mapped value rather than the level's name.
  thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: "medium", high: "strong" },
  compat: { thinkingFormat: "openai", supportsReasoningEffort: true },
  samplingParams: { temperature: 0.6, chat_template_kwargs: { preserve_thinking: true } },
  samplingParamsByThinkingLevel: { off: { temperature: 0.7 } },
} as const;

/** Thinks only at high: every other level pi knows is hidden. */
const highOnlyModel = {
  id: "example-high-only",
  reasoning: true,
  thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: "high" },
} as const;

/** Sends thinking as `chat_template_kwargs.enable_thinking`, never the mapped effort string. */
const templateModel = {
  id: "example-template",
  reasoning: true,
  thinkingLevelMap: { off: "none" },
  compat: { thinkingFormat: "qwen-chat-template" },
} as const;

// spec: DMN-1696
test("model declarations copy only valid thinking settings and never quote their contents", () => {
  const baseUrl = "http://127.0.0.1:8080/v1";
  const declared = checkModelProvider("example-local", {
    baseUrl,
    models: [thinkingModel, { id: "example-plain" }],
  });
  expect(declared.models).toEqual([thinkingModel, { id: "example-plain" }]);
  // A copy: later changes to the init's objects do not reach the daemon.
  expect(declared.models[0]?.samplingParams).not.toBe(thinkingModel.samplingParams);

  const secret = "secret-value-1234";
  const rejected: [Record<string, unknown>, string][] = [
    [{ reasoning: "yes" }, "reasoning must be a boolean"],
    [{ thinkingLevelMap: { off: "none" } }, "thinkingLevelMap requires reasoning: true"],
    [{ reasoning: false, compat: { supportsReasoningEffort: true } }, "compat requires reasoning: true"],
    [{ reasoning: true, thinkingLevelMap: { [secret]: "low" } }, "thinkingLevelMap: only off"],
    [{ reasoning: true, thinkingLevelMap: { low: `${secret} x` } }, "thinkingLevelMap values"],
    [{ reasoning: true, thinkingLevelMap: { low: 3 } }, "thinkingLevelMap values"],
    [
      { reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null } },
      "at least one thinking level",
    ],
    [{ reasoning: true, compat: { thinkingFormat: secret } }, "compat.thinkingFormat must be one of"],
    [{ reasoning: true, compat: { thinkingFormat: "chat-template" } }, "compat.thinkingFormat must be one of"],
    [{ reasoning: true, compat: { [secret]: true } }, "compat: only thinkingFormat"],
    [{ reasoning: true, compat: { supportsReasoningEffort: secret } }, "must be a boolean"],
    [{ samplingParams: { messages: [secret] } }, "samplingParams cannot set"],
    [{ samplingParams: { store: true } }, "samplingParams cannot set"],
    [{ samplingParamsByThinkingLevel: { low: { store: true } } }, "samplingParamsByThinkingLevel.low cannot set"],
    [{ samplingParams: JSON.parse(`{"__proto__": {"x": "${secret}"}}`) }, "__proto__ is not a supported field"],
    [{ samplingParams: { nested: JSON.parse(`{"__proto__": "${secret}"}`) } }, "__proto__ is not a supported field"],
    [{ samplingParams: { "": 1 } }, "samplingParams cannot set"],
    [{ samplingParams: { temperature: Number.POSITIVE_INFINITY } }, "numbers must be finite"],
    [{ samplingParams: { stop: new Date() } }, "plain JSON data"],
    [{ samplingParams: { hook: () => secret } }, "plain JSON data"],
    [{ samplingParams: { deep: [[[[[[[[[secret]]]]]]]]] } }, "nested deeper"],
    [{ samplingParams: [secret] }, "plain JSON data"],
    [{ samplingParamsByThinkingLevel: { [secret]: {} } }, "samplingParamsByThinkingLevel: only off"],
    [{ samplingParamsByThinkingLevel: { high: { model: secret } } }, "samplingParamsByThinkingLevel.high cannot set"],
    [{ [secret]: true }, "only id, name"],
  ];
  // Getters are never run: their own errors could carry configuration values.
  let getterCalls = 0;
  const getter = () => {
    getterCalls += 1;
    throw new Error(secret);
  };
  const withGetter = Object.defineProperty({}, "temperature", { get: getter, enumerable: true });
  const arrayWithGetter = Object.defineProperty([0], "0", { get: getter, enumerable: true });
  rejected.push(
    [{ samplingParams: withGetter }, "getters and setters are not supported"],
    [{ samplingParams: { stop: arrayWithGetter } }, "getters and setters are not supported"],
  );
  // A getter on the model itself, which a spread into a test model would run.
  const modelWithGetter = Object.defineProperty({ id: "example-model" }, "name", { get: getter, enumerable: true });
  expect(() => checkModelProvider("example-local", { baseUrl, models: [modelWithGetter] })).toThrow(
    "getters and setters are not supported",
  );
  // Proxies are refused before any trap runs.
  let trapCalls = 0;
  const trap = () => {
    trapCalls += 1;
    throw new Error(secret);
  };
  const traps = { getPrototypeOf: trap, ownKeys: trap, get: trap, getOwnPropertyDescriptor: trap, has: trap };
  rejected.push(
    [{ samplingParams: new Proxy({}, traps) }, "proxies are not supported"],
    [{ samplingParams: { nested: new Proxy({}, traps) } }, "proxies are not supported"],
    [{ samplingParams: { stop: new Proxy([], traps) } }, "proxies are not supported"],
    [{ reasoning: true, compat: new Proxy({}, traps) }, "proxies are not supported"],
  );
  // Symbol-keyed fields fail rather than being dropped, and their getters never run.
  const symbolArray = Object.defineProperty([1], Symbol("extra"), { get: getter, enumerable: true });
  rejected.push([{ samplingParams: { stop: symbolArray } }, "symbol keys are not supported"]);
  for (const [fields, message] of rejected) {
    let error: unknown;
    try {
      checkModelProvider("example-local", { baseUrl, models: [{ id: "example-model", ...fields }] as never });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(TypeError);
    expect(String(error)).toContain(message);
    expect(String(error)).not.toContain(secret);
  }
  expect(() => checkModelProvider("example-local", new Proxy({ baseUrl, models: [] }, traps))).toThrow(
    "proxies are not supported",
  );
  expect(() => checkModelProvider("example-local", { baseUrl, models: new Proxy([], traps) })).toThrow(
    "proxies are not supported",
  );
  expect(getterCalls).toBe(0);
  expect(trapCalls).toBe(0);
});

// spec: DMN-1696
test("a declared reasoning model offers its mapped levels and sends the mapped effort and sampling", async () => {
  await using llm = FakeLlm.start({
    model: thinkingModel.id,
    steps: [
      { reply: { text: "Thought hard." } },
      { reply: { text: "Did not think." } },
      { reply: { text: "Template thought." } },
      { reply: { text: "Template did not think." } },
    ],
  });
  const agentDir = mkdtempSync(join(tmpdir(), "omfp-model-thinking-"));
  try {
    const declared = checkModelProvider("example-local", {
      baseUrl: llm.baseUrl,
      models: [thinkingModel, { id: "example-plain" }, highOnlyModel, templateModel],
    });
    const runtime = await createModelRuntime(agentDir, [declared]);
    const model = runtime.getModel("example-local", thinkingModel.id);
    const plain = runtime.getModel("example-local", "example-plain");
    if (model === undefined || plain === undefined) throw new Error("declared models are missing");
    expect(getSupportedThinkingLevels(model)).toEqual(["off", "low", "medium", "high"]);
    expect(getSupportedThinkingLevels(plain)).toEqual(["off"]);
    const highOnly = runtime.getModel("example-local", highOnlyModel.id);
    if (highOnly === undefined) throw new Error("declared models are missing");
    expect(getSupportedThinkingLevels(highOnly)).toEqual(["high"]);
    // A saved or requested level outside the offered ones clamps to the one left.
    expect(clampThinkingLevel(highOnly, "off")).toBe("high");
    expect(clampThinkingLevel(highOnly, "low")).toBe("high");

    const context = { messages: [{ role: "user" as const, content: "Hello", timestamp: 0 }] };
    expect((await runtime.completeSimple(model, context, { reasoning: "high" })).stopReason).toBe("stop");
    expect((await runtime.completeSimple(model, context)).stopReason).toBe("stop");
    expect(
      llm.requests().map(({ reasoning_effort, temperature, chat_template_kwargs, store }) => ({
        reasoning_effort,
        temperature,
        chat_template_kwargs,
        store,
      })),
    ).toEqual([
      { reasoning_effort: "strong", temperature: 0.6, chat_template_kwargs: { preserve_thinking: true }, store: false },
      { reasoning_effort: "none", temperature: 0.7, chat_template_kwargs: { preserve_thinking: true }, store: false },
    ]);

    // Levels come from the map; how a level reaches the server depends on the format.
    const template = runtime.getModel("example-local", templateModel.id);
    if (template === undefined) throw new Error("declared models are missing");
    expect((await runtime.completeSimple(template, context, { reasoning: "medium" })).stopReason).toBe("stop");
    expect((await runtime.completeSimple(template, context)).stopReason).toBe("stop");
    expect(
      llm
        .requests()
        .slice(2)
        .map(({ reasoning_effort, chat_template_kwargs }) => ({ reasoning_effort, chat_template_kwargs })),
    ).toEqual([
      { reasoning_effort: undefined, chat_template_kwargs: { enable_thinking: true, preserve_thinking: true } },
      { reasoning_effort: undefined, chat_template_kwargs: { enable_thinking: false, preserve_thinking: true } },
    ]);
    expect(llm.failures()).toEqual([]);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});
