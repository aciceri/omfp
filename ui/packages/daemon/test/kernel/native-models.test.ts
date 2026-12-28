/** The models of native accounts and the choice of one per chat (DMN-2050, DMN-2051, PRT-731, PRT-732). */
import { expect, test } from "bun:test";
import { type AvailableModel, INDEX_TOPIC, threadTopic } from "@omfp/protocol";

import { claudeModels, codexModels, levelFor } from "../../src/native/catalog.ts";
import { NativeModels } from "../../src/native/models.ts";
import type { LocalProfile } from "../../src/native/profiles.ts";
import { configured } from "./profiles.ts";
import { client, removeDir, until } from "./support.ts";

const LISTS = {
  claude: [
    ["claude-opus-5-6", ["low", "medium", "high", "xhigh", "max"], "high"],
    ["claude-sonnet-5-6", ["low", "medium", "high"], "high"],
    ["claude-haiku-4-5", [], undefined],
  ],
  codex: [
    ["fixture", ["low", "medium", "high", "xhigh", "max"], "medium"],
    ["fixture-mini", ["low", "medium"], "low"],
  ],
  antigravity: [
    ["neon", ["low", "medium", "high", "xhigh"], "high"],
    ["carbon", ["low", "medium", "high"], "high"],
    ["orchestrator", [], undefined],
  ],
} as const;

// spec: DMN-2050, DMN-2051, PRT-731, PRT-732
test.each([
  ["claude", "claude-sonnet-5-6", "claude-opus-5-6"],
  ["codex", "fixture-mini", "fixture"],
  ["antigravity", "carbon", "neon"],
] as const)(
  "%s lists each model with its own levels, starts a chat on one, and switches it running, stopped and after a restart",
  async (kind, first, second) => {
    const f = configured();
    f.write([f[kind]]);
    let t = await f.launch();
    let c = client(t.daemon);
    const say = async (threadId: string, replies: number) => {
      await c.call("thread.prompt", { threadId, text: "model?" });
      await until(c, `reply ${replies}`, (m) => {
        const state = m.thread(threadId)?.state;
        return state?.settled === true && state.transcript.length === 2 * replies;
      });
      return JSON.stringify(c.model.thread(threadId)?.state.transcript.at(-1));
    };
    const state = async (threadId: string) => {
      const { model, thinkingLevel } = (await c.call("thread.state", { threadId })) as Record<string, unknown>;
      return { model, thinkingLevel };
    };
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
      if (!profile) throw new Error("Missing profile");
      const { offer } = profile;
      const { models } = await c.call("harnesses.models", { workspaceId, offer });
      expect(models.map((m) => [m.id, m.thinkingLevels, m.defaultThinkingLevel] as const) as unknown).toEqual(
        LISTS[kind].map((row) => [...row]),
      );
      expect(models.filter((m) => m.isDefault).map((m) => m.id)).toEqual([LISTS[kind][0][0]]);
      expect(new Set(models.map((m) => m.provider))).toEqual(new Set([kind]));
      expect(JSON.stringify(models)).not.toContain(t.dir);
      await expect(c.call("harnesses.models", { workspaceId, offer: "0".repeat(64) })).rejects.toMatchObject({
        failure: { error: { code: "conflict" } },
      });

      const start = { workspaceId, offer, access: "full" } as const;
      for (const model of ["no such model", "unlisted"])
        await expect(c.call("harnesses.create", { ...start, model })).rejects.toMatchObject({
          failure: { error: { code: "bad_request" } },
        });
      expect(c.model.index.threads.size).toBe(0);

      const { id } = await c.call("harnesses.create", { ...start, model: first, thinkingLevel: "medium" });
      c.subscribe(INDEX_TOPIC);
      c.subscribe(threadTopic(id));
      const name = (modelId: string) => models.find((m) => m.id === modelId)?.name;
      const on = (modelId: string) => ({ provider: kind, id: modelId, name: name(modelId) });
      // Chosen before its worker ever ran.
      expect(await state(id)).toEqual({ model: on(first), thinkingLevel: "medium" });
      expect(await say(id, 1)).toContain(`model=${first} effort=medium`);
      expect(await state(id)).toEqual({ model: on(first), thinkingLevel: "medium" });
      expect((await c.call("thread.models", { threadId: id })).models).toEqual(models);

      // Running: the level stays where the new model takes it.
      await c.call("thread.set_model", { threadId: id, provider: kind, modelId: second });
      expect(await state(id)).toEqual({ model: on(second), thinkingLevel: "medium" });
      await c.call("thread.set_thinking", { threadId: id, level: "xhigh" });
      expect(await say(id, 2)).toContain(`model=${second} effort=xhigh`);
      // The first has no `xhigh`: it runs at its own default instead.
      const fallback = models.find((m) => m.id === first)?.defaultThinkingLevel;
      await c.call("thread.set_model", { threadId: id, provider: kind, modelId: first });
      expect(await state(id)).toEqual({ model: on(first), thinkingLevel: fallback });
      expect(await say(id, 3)).toContain(`model=${first} effort=${fallback}`);
      await expect(
        c.call("thread.set_model", { threadId: id, provider: kind, modelId: "unlisted" }),
      ).rejects.toMatchObject({ failure: { error: { code: "bad_request" } } });

      c.close();
      await t.stop();
      t = await f.launch();
      c = client(t.daemon);
      c.subscribe(INDEX_TOPIC);
      c.subscribe(threadTopic(id));
      await until(c, "thread listed after restart", (m) => m.index.threads.has(id));
      expect(await state(id)).toMatchObject({ model: { id: first }, thinkingLevel: fallback });
      // Stopped: only stored, and no worker starts for it.
      await c.call("thread.set_model", { threadId: id, provider: kind, modelId: second });
      expect(await state(id)).toEqual({ model: on(second), thinkingLevel: fallback });
      expect(c.model.index.threads.get(id)?.process.state).toBe("stopped");
      expect(await say(id, 4)).toContain(`model=${second} effort=${fallback}`);
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  30000,
);

// spec: DMN-2050
test("Claude's aliases become the model each stands for, named once, with the settings' model and effort as default", () => {
  const efforts = { supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] };
  const raw = [
    { value: "default", resolvedModel: "claude-opus-5-6", displayName: "Default (recommended)", ...efforts },
    { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6", ...efforts },
    { value: "sonnet", resolvedModel: "claude-sonnet-5-6", displayName: "Sonnet 5.6", ...efforts },
    { value: "claude-opus-5", displayName: "Opus 5", overflow: true, ...efforts },
    { displayName: "No value" },
    "nonsense",
  ];
  const shown = (models: readonly AvailableModel[]) =>
    models.map((m) => [m.id, m.name, m.isDefault ?? false, m.older ?? false, m.defaultThinkingLevel]);
  expect(shown(claudeModels(raw))).toEqual([
    ["claude-opus-5-6", "Opus 5.6", true, false, "high"],
    ["claude-sonnet-5-6", "Sonnet 5.6", false, false, "high"],
    ["claude-opus-5", "Opus 5", false, true, "high"],
  ]);
  expect(shown(claudeModels(raw, { model: "sonnet", effort: "medium" }))).toEqual([
    ["claude-opus-5-6", "Opus 5.6", false, false, "medium"],
    ["claude-sonnet-5-6", "Sonnet 5.6", true, false, "medium"],
    ["claude-opus-5", "Opus 5", false, true, "medium"],
  ]);
  expect(claudeModels(undefined)).toEqual([]);
  expect(codexModels([{ model: "a" }, { model: "b", hidden: true }])).toEqual([
    { provider: "codex", id: "a", name: "a", thinkingLevels: [], isDefault: true },
  ]);
});

// spec: DMN-2051
test("a level the model does not take gives way to its default, then to its strongest", () => {
  const model = { thinkingLevels: ["low", "high"], defaultThinkingLevel: "low" };
  expect(levelFor(model, "high")).toBe("high");
  expect(levelFor(model, "max")).toBe("low");
  expect(levelFor({ thinkingLevels: ["low", "high"] }, undefined)).toBe("high");
  expect(levelFor({ thinkingLevels: [] }, "high")).toBeUndefined();
});

function profile(id: string): LocalProfile {
  const identity = { id: "A", kind: "codex", node: "n", account: "a", access: "full", tools: "omfp" } as const;
  return {
    binding: { version: 1, identity: { ...identity, id, checksLogin: false }, revision: id },
    home: "/home/a",
    command: ["/bin/codex"],
    slots: 1,
  };
}

// spec: DMN-2050
test("one list serves the profiles of an account, concurrent asks share a read, and a failure is asked again", async () => {
  const models = [{ provider: "codex", id: "a", name: "A" }];
  let reads = 0;
  let fail = true;
  const native = new NativeModels(async () => {
    reads++;
    if (fail) throw new Error("not signed in");
    return models;
  });
  await expect(native.list(profile("A"), "/w")).rejects.toThrow("not signed in");
  expect(native.peek(profile("A"), "/w")).toBeUndefined();
  fail = false;
  const [a, b] = await Promise.all([native.list(profile("A"), "/w"), native.list(profile("B"), "/w")]);
  expect(a).toEqual(models);
  expect(b).toBe(a);
  expect(reads).toBe(2);
  expect(native.peek(profile("B"), "/w")).toBe(a);
  await native.list(profile("A"), "/other");
  expect(reads).toBe(3);
});

// spec: DMN-2098, PRT-748
test("the picker can browse an old list but a default must await its renewal, including a failed one", async () => {
  const account = profile("A");
  let now = 100;
  const first = [{ provider: "codex", id: "old", name: "Old" }];
  const next = Promise.withResolvers<never>();
  let reads = 0;
  const native = new NativeModels(
    async () => (++reads === 1 ? first : next.promise),
    () => now,
  );
  expect(await native.list(account, "/w", "confirm")).toBe(first);
  now += 601_000;
  expect(await native.list(account, "/w")).toBe(first);
  const confirmed = native.list(account, "/w", "confirm");
  next.reject(new Error("provider offline"));
  await expect(confirmed).rejects.toThrow("provider offline");
  expect(reads).toBe(2);
});
