// The `telemetry` setting: what `ctx.settings` accepts, how declarations merge, and the effective configuration.

import { expect, test } from "bun:test";
import { checkTelemetry, telemetryConfig } from "../../src/telemetry/config.ts";
import { checkSettings, mergeSettings } from "../../src/workspace/settings.ts";

// spec: DMN-1261
test("a wrong telemetry key or value throws naming it", () => {
  const wrong: [unknown, string][] = [
    ["http://x", "`telemetry` must be an object"],
    [{ url: "http://x" }, "unknown key `telemetry.url`"],
    [{ endpoint: "ftp://x" }, "`telemetry.endpoint` must be an http:// or https:// URL"],
    [{ protocol: "grpc" }, "`telemetry.protocol` must be one of http/protobuf, http/json"],
    [{ headers: { authorization: 1 } }, "`telemetry.headers.authorization` must be a string"],
    [{ serviceName: "" }, "`telemetry.serviceName` must be a name"],
    [{ sampling: 1.5 }, "`telemetry.sampling` must be a number from 0 to 1"],
    [{ includeContent: "yes" }, "`telemetry.includeContent` must be true or false"],
    [{ metricsIntervalMs: 10 }, "`telemetry.metricsIntervalMs` must be a whole number from 100"],
    [{ resourceAttributes: { a: null } }, "`telemetry.resourceAttributes.a` must be a string, a number or a boolean"],
    [{ signals: ["traces", "profiles"] }, "`telemetry.signals` must list some of traces, metrics, logs"],
  ];
  for (const [value, message] of wrong) expect(() => checkTelemetry(value)).toThrow(message);
});

// spec: DMN-1260, DMN-1261
test("telemetry is off without an endpoint; declarations merge key by key and null turns it off", () => {
  expect(telemetryConfig(undefined)).toBeUndefined();
  expect(telemetryConfig(checkTelemetry({ includeContent: true }))).toBeUndefined();
  const preset = checkSettings({
    telemetry: { endpoint: "https://otel.example", headers: { authorization: "Basic x" } },
  });
  const own = checkSettings({ telemetry: { includeContent: true, sampling: 0.25 } });
  const merged = mergeSettings(preset, own);
  expect(telemetryConfig(merged.telemetry)).toEqual({
    endpoint: "https://otel.example",
    protocol: "http/protobuf",
    headers: { authorization: "Basic x" },
    serviceName: "omfp",
    sampling: 0.25,
    includeContent: true,
    metricsIntervalMs: 60_000,
    resourceAttributes: {},
    signals: ["traces", "metrics", "logs"],
  });
  expect(telemetryConfig(mergeSettings(merged, checkSettings({ telemetry: null })).telemetry)).toBeUndefined();
});
