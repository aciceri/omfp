/** Validate declarations before crossing from the user init host to the daemon. */

import { expect, test } from "bun:test";
import { checkModelProvider } from "../../src/workspace/model-providers.ts";

// spec: DMN-1692
test("model providers cannot override built-ins or send credentials to an insecure endpoint", () => {
  const models = [{ id: "local/chat" }];
  const local = { baseUrl: "http://127.0.0.1:8080/v1", models };
  expect(checkModelProvider("new-provider", { ...local, apiKeyEnv: "LOCAL_MODEL_KEY" })).toEqual({
    id: "new-provider",
    ...local,
    apiKeyEnv: "LOCAL_MODEL_KEY",
  });
  expect(() => checkModelProvider("openai", local)).toThrow("built-in provider");
  expect(() => checkModelProvider("new-provider", { ...local, apiKeyEnv: "!example" })).toThrow("variable name");
  for (const baseUrl of [
    "http://127.example.test/v1",
    "https://user:password@example.test/v1",
    "https://example.test/v1?query",
    "https://example.test/v1#fragment",
  ]) {
    expect(() => checkModelProvider("new-provider", { baseUrl, models })).toThrow("baseUrl");
  }
  expect(checkModelProvider("new-provider", { ...local, baseUrl: "https://example.test/v1" }).baseUrl).toBe(
    "https://example.test/v1",
  );
});
