/**
 * An in-process OTLP/HTTP collector for the telemetry tests: `Bun.serve` on port 0 taking `POST /v1/traces`,
 * `/v1/metrics` and `/v1/logs` in OTLP JSON (`http/json`), flattened into spans, metric names and log records with
 * their resource's attributes; `posts` counts every request, whatever its encoding.
 */

/** An OTLP JSON attribute value. */
interface AnyValue {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
  arrayValue?: { values?: AnyValue[] };
}

interface KeyValue {
  key: string;
  value: AnyValue;
}

type Attributes = Record<string, unknown>;

/** One received span. */
export interface CollectedSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  kind: number;
  attributes: Attributes;
  /** `2`: error. */
  status: number;
  statusMessage: string;
  links: { traceId: string; spanId: string }[];
  resource: Attributes;
}

/** One received log record. */
export interface CollectedLog {
  body: string;
  traceId: string;
  spanId: string;
  severityNumber: number;
  resource: Attributes;
}

/** One received metric, by name, with its data points' attributes. */
export interface CollectedMetric {
  name: string;
  points: Attributes[];
  resource: Attributes;
}

export class Collector {
  readonly spans: CollectedSpan[] = [];
  readonly logs: CollectedLog[] = [];
  readonly metrics: CollectedMetric[] = [];
  /** Every request, by path. */
  readonly posts: { path: string; contentType: string; authorization: string | null }[] = [];
  readonly #server: ReturnType<typeof Bun.serve>;

  constructor() {
    this.#server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        const contentType = request.headers.get("content-type") ?? "";
        this.posts.push({ path, contentType, authorization: request.headers.get("authorization") });
        if (contentType === "application/json") this.#take(path, await request.json());
        return Response.json({});
      },
    });
  }

  /** The OTLP base URL. */
  get endpoint(): string {
    return `http://127.0.0.1:${this.#server.port}`;
  }

  stop(): void {
    void this.#server.stop(true);
  }

  #take(path: string, body: unknown): void {
    const data = body as Record<string, { resource?: { attributes?: KeyValue[] }; [key: string]: unknown }[]>;
    if (path === "/v1/traces") {
      for (const resourceSpans of data.resourceSpans ?? []) {
        const resource = attributes(resourceSpans.resource?.attributes);
        for (const scope of (resourceSpans.scopeSpans ?? []) as { spans?: Record<string, unknown>[] }[]) {
          for (const span of scope.spans ?? []) {
            this.spans.push({
              traceId: String(span.traceId),
              spanId: String(span.spanId),
              parentSpanId: String(span.parentSpanId ?? ""),
              name: String(span.name),
              kind: Number(span.kind),
              attributes: attributes(span.attributes as KeyValue[] | undefined),
              status: Number((span.status as { code?: number } | undefined)?.code ?? 0),
              statusMessage: String((span.status as { message?: string } | undefined)?.message ?? ""),
              links: ((span.links ?? []) as { traceId: string; spanId: string }[]).map(({ traceId, spanId }) => ({
                traceId,
                spanId,
              })),
              resource,
            });
          }
        }
      }
    } else if (path === "/v1/logs") {
      for (const resourceLogs of data.resourceLogs ?? []) {
        const resource = attributes(resourceLogs.resource?.attributes);
        for (const scope of (resourceLogs.scopeLogs ?? []) as { logRecords?: Record<string, unknown>[] }[]) {
          for (const record of scope.logRecords ?? []) {
            this.logs.push({
              body: String(value((record.body ?? {}) as AnyValue)),
              traceId: String(record.traceId ?? ""),
              spanId: String(record.spanId ?? ""),
              severityNumber: Number(record.severityNumber ?? 0),
              resource,
            });
          }
        }
      }
    } else if (path === "/v1/metrics") {
      for (const resourceMetrics of data.resourceMetrics ?? []) {
        const resource = attributes(resourceMetrics.resource?.attributes);
        for (const scope of (resourceMetrics.scopeMetrics ?? []) as { metrics?: Record<string, unknown>[] }[]) {
          for (const metric of scope.metrics ?? []) {
            const kind = (metric.sum ?? metric.gauge ?? metric.histogram) as
              | { dataPoints?: { attributes?: KeyValue[] }[] }
              | undefined;
            const points = (kind?.dataPoints ?? []).map((point) => attributes(point.attributes));
            this.metrics.push({ name: String(metric.name), points, resource });
          }
        }
      }
    }
  }
}

function attributes(list: KeyValue[] | undefined): Attributes {
  return Object.fromEntries((list ?? []).map(({ key, value: v }) => [key, value(v)]));
}

function value(v: AnyValue): unknown {
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.boolValue !== undefined) return v.boolValue;
  if (v.arrayValue !== undefined) return (v.arrayValue.values ?? []).map(value);
  return undefined;
}
