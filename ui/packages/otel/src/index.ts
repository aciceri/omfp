/**
 * `@omfp/otel`: presets of omfp's OpenTelemetry export (`ctx.settings({ telemetry })`, DMN-1269), as cordis plugins
 * for the user's init file:
 *
 * ```ts
 * import { langfuse, otlp } from "@omfp/otel";
 * export default (ctx) => {
 *   ctx.plugin(langfuse({ publicKey: "pk-lf-…", secretKey: "sk-lf-…" }));
 *   // or any OTLP/HTTP collector:
 *   ctx.plugin(otlp({ endpoint: "http://localhost:4318", headers: { "x-api-key": "…" } }));
 * };
 * ```
 *
 * - `langfuse({ host?, publicKey, secretKey, … })`: Langfuse's OTLP endpoint `<host>/api/public/otel` (default host
 *   `https://cloud.langfuse.com`), its Basic authorization from the key pair, traces only (Langfuse takes no metrics or
 *   logs);
 * - `otlp({ endpoint, … })`: any OTLP/HTTP collector.
 *
 * Both take the other `telemetry` keys (`protocol`, `serviceName`, `sampling`, `includeContent`, `metricsIntervalMs`,
 * `resourceAttributes`, `signals`); `langfuseTelemetry` returns Langfuse's settings alone, for a plugin of one's own.
 */

import type { Context, TelemetrySettings } from "../../daemon/src/workspace/api.ts";

/** Where Langfuse Cloud takes OTLP. */
export const LANGFUSE_CLOUD = "https://cloud.langfuse.com";

/** The keys of `telemetry` the presets pass through. */
type Passed = Omit<TelemetrySettings, "endpoint">;

/** `langfuse`'s options. */
export interface LangfuseOptions extends Omit<Passed, "headers"> {
  /** The Langfuse instance (default {@link LANGFUSE_CLOUD}), e.g. `https://us.cloud.langfuse.com` or a self-hosted one. */
  host?: string;
  publicKey: string;
  secretKey: string;
  /** More headers beside the authorization. */
  headers?: Record<string, string>;
}

/** `otlp`'s options: `telemetry` with its `endpoint`. */
export interface OtlpOptions extends Passed {
  endpoint: string;
}

/** A plugin declaring one `telemetry` setting. */
export interface TelemetryPlugin {
  readonly name: string;
  apply(ctx: Context): void;
}

/** The `telemetry` setting of a Langfuse project. */
export function langfuseTelemetry({
  host,
  publicKey,
  secretKey,
  headers,
  ...rest
}: LangfuseOptions): TelemetrySettings {
  const base = (host ?? LANGFUSE_CLOUD).replace(/\/+$/, "");
  return {
    signals: ["traces"],
    ...rest,
    endpoint: `${base}/api/public/otel`,
    headers: { ...headers, authorization: `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString("base64")}` },
  };
}

/** Exports omfp's traces to Langfuse. */
export function langfuse(options: LangfuseOptions): TelemetryPlugin {
  const telemetry = langfuseTelemetry(options);
  return { name: "otel-langfuse", apply: (ctx) => void ctx.settings({ telemetry }) };
}

/** Exports omfp's traces, metrics and logs to an OTLP/HTTP collector. */
export function otlp(options: OtlpOptions): TelemetryPlugin {
  const telemetry: TelemetrySettings = { ...options };
  return { name: "otel-otlp", apply: (ctx) => void ctx.settings({ telemetry }) };
}
