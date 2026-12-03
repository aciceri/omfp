/**
 * OTLP over HTTP with `fetch` (DMN-1260): one exporter per signal (traces, metrics, logs), posting each batch to
 * `<endpoint>/v1/<signal>` as OTLP protobuf (`http/protobuf`, the default) or OTLP JSON (`http/json`), serialized by
 * `@opentelemetry/otlp-transformer`, with the configured headers. Bun has no Node `http` agent worth the official
 * exporters' weight here, and `fetch` runs the same in the kernel and in every worker. A failed post fails its batch
 * (the SDK drops it); the first failure after a success is reported once through `report`, so a collector that is
 * down is one line, not one per batch.
 */

import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import {
  type ISerializer,
  JsonLogsSerializer,
  JsonMetricsSerializer,
  JsonTraceSerializer,
  ProtobufLogsSerializer,
  ProtobufMetricsSerializer,
  ProtobufTraceSerializer,
} from "@opentelemetry/otlp-transformer";
import type { ReadableLogRecord } from "@opentelemetry/sdk-logs";
import type { ResourceMetrics } from "@opentelemetry/sdk-metrics";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import type { TelemetryConfig, TelemetrySignal } from "./config.ts";

/** How long one post may take before its batch fails. */
const POST_TIMEOUT_MS = 10_000;

/** Posts serialized batches of one signal and keeps track of the posts in flight. */
class Poster<T> {
  readonly #url: string;
  readonly #headers: Record<string, string>;
  readonly #pending = new Set<Promise<void>>();
  #failing = false;

  constructor(
    config: TelemetryConfig,
    readonly signal: TelemetrySignal,
    private readonly serializer: ISerializer<T, unknown>,
    private readonly report: (line: string) => void,
  ) {
    this.#url = `${config.endpoint.replace(/\/+$/, "")}/v1/${signal}`;
    this.#headers = {
      ...config.headers,
      "content-type": config.protocol === "http/json" ? "application/json" : "application/x-protobuf",
    };
  }

  export(data: T, done: (result: ExportResult) => void): void {
    const body = this.serializer.serializeRequest(data);
    if (body === undefined) {
      done({ code: ExportResultCode.FAILED, error: new Error(`cannot serialize the ${this.signal}`) });
      return;
    }
    const post = this.#post(body).then(done);
    this.#pending.add(post);
    void post.finally(() => this.#pending.delete(post));
  }

  /** Waits for the posts in flight. */
  async flush(): Promise<void> {
    await Promise.all([...this.#pending]);
  }

  async #post(body: Uint8Array): Promise<ExportResult> {
    try {
      const response = await fetch(this.#url, {
        method: "POST",
        headers: this.#headers,
        // The serializers' arrays are backed by plain `ArrayBuffer`s.
        body: body as Uint8Array<ArrayBuffer>,
        signal: AbortSignal.timeout(POST_TIMEOUT_MS),
      });
      // The body is drained so the connection can be reused.
      await response.arrayBuffer();
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      this.#failing = false;
      return { code: ExportResultCode.SUCCESS };
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (!this.#failing) this.report(`telemetry: exporting ${this.signal} to ${this.#url} failed: ${failure.message}`);
      this.#failing = true;
      return { code: ExportResultCode.FAILED, error: failure };
    }
  }
}

/** The span exporter of `config`. */
export class OtlpSpanExporter {
  readonly #poster: Poster<ReadableSpan[]>;

  constructor(config: TelemetryConfig, report: (line: string) => void) {
    const serializer = config.protocol === "http/json" ? JsonTraceSerializer : ProtobufTraceSerializer;
    this.#poster = new Poster(config, "traces", serializer, report);
  }

  export(spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    this.#poster.export(spans, done);
  }

  forceFlush(): Promise<void> {
    return this.#poster.flush();
  }

  shutdown(): Promise<void> {
    return this.#poster.flush();
  }
}

/** The metric exporter of `config` (cumulative temporality, the SDK's default). */
export class OtlpMetricExporter {
  readonly #poster: Poster<ResourceMetrics>;

  constructor(config: TelemetryConfig, report: (line: string) => void) {
    const serializer = config.protocol === "http/json" ? JsonMetricsSerializer : ProtobufMetricsSerializer;
    this.#poster = new Poster(config, "metrics", serializer, report);
  }

  export(metrics: ResourceMetrics, done: (result: ExportResult) => void): void {
    this.#poster.export(metrics, done);
  }

  forceFlush(): Promise<void> {
    return this.#poster.flush();
  }

  shutdown(): Promise<void> {
    return this.#poster.flush();
  }
}

/** The log record exporter of `config`. */
export class OtlpLogExporter {
  readonly #poster: Poster<ReadableLogRecord[]>;

  constructor(config: TelemetryConfig, report: (line: string) => void) {
    const serializer = config.protocol === "http/json" ? JsonLogsSerializer : ProtobufLogsSerializer;
    this.#poster = new Poster(config, "logs", serializer, report);
  }

  export(logs: ReadableLogRecord[], done: (result: ExportResult) => void): void {
    this.#poster.export(logs, done);
  }

  forceFlush(): Promise<void> {
    return this.#poster.flush();
  }

  shutdown(): Promise<void> {
    return this.#poster.flush();
  }
}
