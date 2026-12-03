// The presets' `telemetry` settings, checked as `ctx.settings` checks them.

import { expect, test } from "bun:test";
import { checkTelemetry } from "../../daemon/src/telemetry/config.ts";
import { LANGFUSE_CLOUD, langfuseTelemetry } from "../src/index.ts";

// spec: DMN-1269
test("langfuse points at the project's OTLP endpoint with its Basic authorization, traces only", () => {
  const settings = langfuseTelemetry({ publicKey: "pk", secretKey: "sk", includeContent: true });
  expect(checkTelemetry(settings)).toEqual({
    signals: ["traces"],
    includeContent: true,
    endpoint: `${LANGFUSE_CLOUD}/api/public/otel`,
    headers: { authorization: `Basic ${btoa("pk:sk")}` },
  });
  expect(langfuseTelemetry({ host: "https://lf.example/", publicKey: "pk", secretKey: "sk" }).endpoint).toBe(
    "https://lf.example/api/public/otel",
  );
});
