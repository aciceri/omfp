// Which model titles a real thread: a runtime made as a thread host makes it (omfp's `auth.json`, no catalog
// refresh), with stored credentials, picks a small model of the thread's provider; without credentials, none.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { titleModelFor } from "../../src/pi/features/session-ops.ts";
import { authFile, createModelRuntime, DEFAULT_MODEL } from "../../src/pi/models.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function agentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omfp-title-model-"));
  dirs.push(dir);
  return dir;
}

// spec: DMN-1070
test("a thread with stored credentials is titled by a small model of its provider; without them by none", async () => {
  const dir = agentDir();
  writeFileSync(authFile(dir), JSON.stringify({ anthropic: { type: "api_key", key: "sk-test" } }));
  const runtime = await createModelRuntime(dir);
  const current = runtime.getModel(DEFAULT_MODEL.provider, DEFAULT_MODEL.id);
  if (current === undefined) throw new Error("the default model is not in pi's catalog");
  const model = await titleModelFor(runtime, current);
  expect(model?.provider).toBe("anthropic");
  expect(model?.id).toContain("haiku");

  const bare = await createModelRuntime(agentDir());
  expect(await titleModelFor(bare, current)).toBeUndefined();
});
