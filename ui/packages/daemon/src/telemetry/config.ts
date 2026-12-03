/**
 * The `telemetry` setting (DMN-1260, DMN-1261): what the user's init file declares with
 * `ctx.settings({ telemetry })`, checked where it is declared, and the effective configuration the kernel hands every
 * host. Telemetry is off unless an `endpoint` is declared; `includeContent` (prompts, replies, tool arguments and
 * results on spans) is off unless declared `true`.
 */

/** The OTLP signals omfp exports. */
export type TelemetrySignal = "traces" | "metrics" | "logs";

/** The OTLP encodings over HTTP. */
export type TelemetryProtocol = "http/protobuf" | "http/json";

/** What `ctx.settings({ telemetry })` takes; each `null` restores the default. */
export interface TelemetrySettings {
  /** The OTLP base URL; each signal is posted to `<endpoint>/v1/<signal>`. Without one, telemetry is off. */
  endpoint?: string | null;
  /** `http/protobuf` (default) or `http/json`. */
  protocol?: TelemetryProtocol | null;
  /** Headers of every post, e.g. `{ authorization: "Basic …" }`. */
  headers?: Record<string, string> | null;
  /** The `service.name` resource attribute (default `omfp`). */
  serviceName?: string | null;
  /** The share of traces kept, from 0 to 1 (default 1): a root span's sampling decision, followed by its children. */
  sampling?: number | null;
  /** Whether spans carry prompts, replies, tool arguments and results (default `false`). */
  includeContent?: boolean | null;
  /** How often metrics are exported, in ms (default 60000). */
  metricsIntervalMs?: number | null;
  /** More resource attributes of every span, metric and log record. */
  resourceAttributes?: Record<string, string | number | boolean> | null;
  /** The signals exported (default all three); a backend taking traces only, e.g. Langfuse, gets `["traces"]`. */
  signals?: TelemetrySignal[] | null;
}

/** The effective telemetry configuration: every default applied. */
export interface TelemetryConfig {
  endpoint: string;
  protocol: TelemetryProtocol;
  headers: Record<string, string>;
  serviceName: string;
  sampling: number;
  includeContent: boolean;
  metricsIntervalMs: number;
  resourceAttributes: Record<string, string | number | boolean>;
  signals: TelemetrySignal[];
}

export const DEFAULT_SERVICE_NAME = "omfp";
export const DEFAULT_METRICS_INTERVAL_MS = 60_000;
/** The shortest `metricsIntervalMs` accepted. */
const MIN_METRICS_INTERVAL_MS = 100;
const PROTOCOLS: readonly TelemetryProtocol[] = ["http/protobuf", "http/json"];
const SIGNALS: readonly TelemetrySignal[] = ["traces", "metrics", "logs"];
const KEYS: readonly (keyof TelemetrySettings)[] = [
  "endpoint",
  "protocol",
  "headers",
  "serviceName",
  "sampling",
  "includeContent",
  "metricsIntervalMs",
  "resourceAttributes",
  "signals",
];

/** `value` checked as `telemetry`: a plain copy; throws a `TypeError` naming the first wrong key. */
export function checkTelemetry(value: unknown): TelemetrySettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("`telemetry` must be an object");
  }
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (!(KEYS as readonly string[]).includes(key)) {
      throw new TypeError(`unknown key \`telemetry.${key}\`: it takes ${KEYS.join(", ")}`);
    }
    if (field === undefined) continue;
    out[key] = field === null ? null : checkKey(key as keyof TelemetrySettings, field);
  }
  return out as TelemetrySettings;
}

function checkKey(key: keyof TelemetrySettings, field: unknown): unknown {
  switch (key) {
    case "endpoint":
      if (typeof field !== "string" || !/^https?:\/\/[^/]/.test(field)) {
        throw new TypeError("`telemetry.endpoint` must be an http:// or https:// URL");
      }
      return field;
    case "protocol":
      if (typeof field !== "string" || !(PROTOCOLS as readonly string[]).includes(field)) {
        throw new TypeError(`\`telemetry.protocol\` must be one of ${PROTOCOLS.join(", ")}`);
      }
      return field;
    case "serviceName":
      if (typeof field !== "string" || field === "") throw new TypeError("`telemetry.serviceName` must be a name");
      return field;
    case "sampling":
      if (typeof field !== "number" || !(field >= 0 && field <= 1)) {
        throw new TypeError("`telemetry.sampling` must be a number from 0 to 1");
      }
      return field;
    case "includeContent":
      if (typeof field !== "boolean") throw new TypeError("`telemetry.includeContent` must be true or false");
      return field;
    case "metricsIntervalMs":
      if (typeof field !== "number" || !Number.isSafeInteger(field) || field < MIN_METRICS_INTERVAL_MS) {
        throw new TypeError(`\`telemetry.metricsIntervalMs\` must be a whole number from ${MIN_METRICS_INTERVAL_MS}`);
      }
      return field;
    case "headers":
      return record(field, "headers", (entry) => typeof entry === "string", "a string");
    case "resourceAttributes":
      return record(
        field,
        "resourceAttributes",
        (entry) => typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean",
        "a string, a number or a boolean",
      );
    case "signals": {
      const valid =
        Array.isArray(field) &&
        field.length > 0 &&
        field.every((signal) => (SIGNALS as readonly unknown[]).includes(signal));
      if (!valid) throw new TypeError(`\`telemetry.signals\` must list some of ${SIGNALS.join(", ")}`);
      return [...new Set(field as TelemetrySignal[])];
    }
  }
}

function record(
  field: unknown,
  key: string,
  valid: (entry: unknown) => boolean,
  what: string,
): Record<string, unknown> {
  if (typeof field !== "object" || field === null || Array.isArray(field)) {
    throw new TypeError(`\`telemetry.${key}\` must be an object`);
  }
  for (const [name, entry] of Object.entries(field)) {
    if (!valid(entry)) throw new TypeError(`\`telemetry.${key}.${name}\` must be ${what}`);
  }
  return { ...field };
}

/** The effective configuration of the merged `telemetry` declarations; `undefined` (off) without an `endpoint`. */
export function telemetryConfig(settings: TelemetrySettings | undefined): TelemetryConfig | undefined {
  const endpoint = settings?.endpoint;
  if (endpoint == null) return undefined;
  return {
    endpoint,
    protocol: settings?.protocol ?? "http/protobuf",
    headers: settings?.headers ?? {},
    serviceName: settings?.serviceName ?? DEFAULT_SERVICE_NAME,
    sampling: settings?.sampling ?? 1,
    includeContent: settings?.includeContent ?? false,
    metricsIntervalMs: settings?.metricsIntervalMs ?? DEFAULT_METRICS_INTERVAL_MS,
    resourceAttributes: settings?.resourceAttributes ?? {},
    signals: settings?.signals ?? [...SIGNALS],
  };
}
