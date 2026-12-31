/** Standalone Pi's model configuration format is not a source for omfp's model catalog. */

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelRuntime, DEFAULT_MODEL } from "../../src/pi/models.ts";
import { FakeLlm } from "../fake-llm/server.ts";

test("legacy profile models.json is ignored without removing built-in models", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "omfp-model-config-"));
  const provider = "legacy-profile";
  const id = "legacy-model";
  await using llm = FakeLlm.start({ model: id, steps: [] });
  try {
    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          [provider]: { baseUrl: llm.baseUrl, api: "openai-completions", apiKey: "test-key", models: [{ id }] },
        },
      }),
    );
    const runtime = await createModelRuntime(agentDir);
    expect(runtime.getModel(DEFAULT_MODEL.provider, DEFAULT_MODEL.id)?.id).toBe(DEFAULT_MODEL.id);
    expect(runtime.getModel(provider, id)).toBeUndefined();
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

// spec: DMN-2040
test("the daemon's fallback model is Claude Opus 5.6 of pi's bundled catalog", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "omfp-default-model-"));
  try {
    expect(DEFAULT_MODEL).toEqual({ provider: "anthropic", id: "claude-opus-5-6" });
    const runtime = await createModelRuntime(agentDir);
    expect(runtime.getModel(DEFAULT_MODEL.provider, DEFAULT_MODEL.id)?.name).toBe("Claude Opus 5.6");
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});
