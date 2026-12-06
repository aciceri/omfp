/**
 * What omfp's code records (DMN-1262..DMN-1267), through `@opentelemetry/api` only: a no-op until `sdk.ts` installs
 * providers in this process (the kernel, or one host's worker). Spans start from `tracer()`, metrics go to the
 * instruments of `instruments()` (made again after each reconfiguration, since a meter belongs to one provider), log
 * records to `emitLog`, carrying the active span's trace and span ids. Attribute names follow the OpenTelemetry
 * semantic conventions where one exists (`rpc.*`, `gen_ai.*`, `error.type`); omfp's own are `omfp.*`.
 */

import {
  type Attributes,
  type Context,
  type Counter,
  context,
  type Histogram,
  logs,
  metrics,
  SeverityNumber,
  type Span,
  SpanStatusCode,
  type Tracer,
  trace,
} from "@opentelemetry/api";

/** The instrumentation scope name of every span, metric and log record (DMN-1455). */
export const SCOPE = "omfp";

/** Running hosts of this process by kind (`thread`, `workspace`, `user`), observed as `omfp.hosts.active`. */
export const activeHosts = new Map<string, number>();
/** Threads of this process running a turn, observed as `omfp.threads.active`. */
export const activeThreads = { count: 0 };

/** omfp's metrics, beside the observed `omfp.hosts.active` and `omfp.threads.active`. */
export interface Instruments {
  /** Model requests, by `gen_ai.provider.name`, `gen_ai.request.model` and `error.type`. */
  modelRequests: Counter;
  /** Tokens, by `gen_ai.token.type` (`input`, `output`) and the model. */
  tokens: Counter;
  /** Cost in USD, by the model. */
  cost: Counter;
  /** How long model requests take (s). */
  modelDuration: Histogram;
  /** How long tool calls take (s), by `gen_ai.tool.name` and `error.type`. */
  toolDuration: Histogram;
  /** Failures, by `omfp.error.kind` (`rpc`, `host`, `model`, `tool`, `job`) and `error.type`. */
  errors: Counter;
  /** Ended job runs, by `omfp.job.outcome` (`exited`, `failed`, `killed`). */
  jobRuns: Counter;
}

/** Bumped by every reconfiguration: instruments of an earlier one belong to a provider that is gone. */
let generation = 0;
let content = false;
let scopeVersion: string | undefined;
let cached: { generation: number; instruments: Instruments } | undefined;

/** Called by `sdk.ts` when replacing or removing providers. */
export function reconfigured(includeContent: boolean, version?: string): void {
  generation++;
  content = includeContent;
  scopeVersion = version;
}

/** Whether spans may carry prompts, replies, tool arguments and results (`telemetry.includeContent`). */
export function includeContent(): boolean {
  return content;
}

export function tracer(): Tracer {
  return trace.getTracer(SCOPE, scopeVersion);
}

/** The instruments of the current meter provider, made (and the gauges registered) once per configuration. */
export function instruments(): Instruments {
  if (cached?.generation === generation) return cached.instruments;
  const meter = metrics.getMeter(SCOPE, scopeVersion);
  meter.createObservableGauge("omfp.hosts.active", { description: "Running hosts" }).addCallback((result) => {
    for (const [kind, count] of activeHosts) result.observe(count, { "omfp.host.kind": kind });
  });
  meter
    .createObservableGauge("omfp.threads.active", { description: "Threads running a turn" })
    .addCallback((result) => result.observe(activeThreads.count));
  const instruments: Instruments = {
    modelRequests: meter.createCounter("omfp.model.requests", { description: "Model requests" }),
    tokens: meter.createCounter("omfp.model.tokens", { description: "Model tokens", unit: "{token}" }),
    cost: meter.createCounter("omfp.model.cost", { description: "Model cost", unit: "USD" }),
    modelDuration: meter.createHistogram("gen_ai.client.operation.duration", {
      description: "Model request duration",
      unit: "s",
    }),
    toolDuration: meter.createHistogram("omfp.tool.duration", { description: "Tool call duration", unit: "s" }),
    errors: meter.createCounter("omfp.errors", { description: "Failures" }),
    jobRuns: meter.createCounter("omfp.job.runs", { description: "Ended job runs" }),
  };
  cached = { generation, instruments };
  return instruments;
}

/** Counts one failure of `kind` with its error code. */
export function countError(kind: string, code: string): void {
  instruments().errors.add(1, { "omfp.error.kind": kind, "error.type": code });
}

/** Ends `span`, as failed with `code` and `message` when given. */
export function endSpan(span: Span, failure?: { code: string; message: string }): void {
  if (failure !== undefined) {
    span.setAttribute("error.type", failure.code);
    span.setStatus({ code: SpanStatusCode.ERROR, message: failure.message });
  }
  span.end();
}

/** The code and message of a thrown value (`RpcFailure`s have a `code`; anything else is `internal`). */
export function failureOf(error: unknown): { code: string; message: string } {
  const code =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
      ? error.code
      : "internal";
  return { code, message: error instanceof Error ? error.message : String(error) };
}

/** The severities of log lines. */
export const Severity = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
} as const;

/** Emits one log record in `ctx` (the active context by default): it carries that span's trace and span ids. */
export function emitLog(
  body: string,
  severity: SeverityNumber = SeverityNumber.INFO,
  attributes: Attributes = {},
  ctx: Context = context.active(),
): void {
  logs.getLogger(SCOPE, scopeVersion).emit({
    body,
    severityNumber: severity,
    severityText: SeverityNumber[severity],
    attributes,
    context: ctx,
  });
}
