/** Conservative successor matching for a retired bundled model (DMN-1704). */

import { expect, test } from "bun:test";
import { newestFamilySuccessor } from "../../src/pi/model-family.ts";

// spec: DMN-1704
test("ranks GPT releases numerically within the exact tier and publisher", () => {
  expect(
    newestFamilySuccessor("openai/gpt-6.2-astra", [
      "openai/gpt-6.9-astra",
      "openai/gpt-7.1-sol",
      "openai/gpt-6.10-astra",
      "openai/gpt-7-astra-preview",
      "gpt-8-astra",
      "other/gpt-8-astra",
      "openai/gpt-7.01-astra",
    ]),
  ).toBe("openai/gpt-6.10-astra");
  expect(newestFamilySuccessor("gpt-6.9-astra", ["gpt-6.10-astra", "gpt-7-astra"])).toBe("gpt-7-astra");
});

// spec: DMN-1704
test("ranks Claude releases without mixing tiers or snapshots", () => {
  expect(
    newestFamilySuccessor("claude-opus-4-5", [
      "claude-opus-4-8",
      "claude-opus-5",
      "claude-opus-5-5",
      "claude-sonnet-6-5",
      "claude-opus-6-5-20261122",
      "claude-opus-6-5-fast",
    ]),
  ).toBe("claude-opus-5-5");
  expect(newestFamilySuccessor("anthropic/claude-fable-5", ["anthropic/claude-fable-5-2"])).toBe(
    "anthropic/claude-fable-5-2",
  );
  expect(newestFamilySuccessor("claude-fable-5", ["claude-fable-5.1", "claude-fable-5.2"])).toBe("claude-fable-5.2");
  expect(
    newestFamilySuccessor("anthropic/claude-opus-5", ["anthropic/claude-opus-6", "anthropic/claude-opus-6.5"]),
  ).toBe("anthropic/claude-opus-6.5");
});

// spec: DMN-1704
test("does not infer a successor from aliases, unfamiliar IDs, or older and equal versions", () => {
  expect(newestFamilySuccessor("balanced", ["cheap", "deepseek-v4.1-flash"])).toBeUndefined();
  expect(newestFamilySuccessor("gemini-4-argon", ["gemini-4-carbon"])).toBeUndefined();
  expect(newestFamilySuccessor("gpt-6.3-astra-preview", ["gpt-6.3-astra"])).toBeUndefined();
  expect(newestFamilySuccessor("gpt-6.3-astra", ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-7-sol"])).toBeUndefined();
  expect(newestFamilySuccessor("gpt-6.3-astra", [])).toBeUndefined();
});

// spec: DMN-1704
test("does not break an ambiguous latest version by catalog order", () => {
  const ambiguous = ["claude-opus-5", "claude-opus-5-0"];
  expect(newestFamilySuccessor("claude-opus-4-5", ambiguous)).toBeUndefined();
  expect(newestFamilySuccessor("claude-opus-4-5", [...ambiguous, "claude-opus-5-1"])).toBe("claude-opus-5-1");
  expect(newestFamilySuccessor("claude-opus-4-5", ["claude-opus-5", "claude-opus-5"])).toBe("claude-opus-5");
  expect(newestFamilySuccessor("claude-opus-4-5", ["claude-opus-5.5", "claude-opus-5-5"])).toBeUndefined();
});
