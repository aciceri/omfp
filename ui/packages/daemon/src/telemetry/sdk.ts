/**
 * The OpenTelemetry SDK of one process (DMN-1260, DMN-1455): the kernel, or the worker of one host. `configureTelemetry`
 * installs the global providers of `@opentelemetry/api` from the effective `telemetry` setting — a tracer provider
 * sampling root spans at `sampling` (children follow their parent), a meter provider exporting every
 * `metricsIntervalMs`, a logger provider — each batching to its OTLP exporter (`otlp.ts`), plus the W3C trace context
 * propagator and an `AsyncLocalStorage` context manager, so the active span follows `await`s. `undefined` removes
 * them: the API is a no-op again. Only the signals of `signals` get a provider. Every span, metric and log record
 * carries the resource `service.name`, `service.version`, `omfp.pi.version`, `omfp.host` (`kernel`, `thread/<id>`,
 * `workspace/<id>`, `user`), `omfp.host.kind` and `resourceAttributes`. In a host, `console` lines also become log
 * records (`bridgeConsole`).
 * Bun has no auto-instrumentation: every span is omfp's own (`signals.ts`).
 */

import { context, logs, metrics, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import type { TelemetryConfig } from "./config.ts";
import { OtlpLogExporter, OtlpMetricExporter, OtlpSpanExporter } from "./otlp.ts";
import { emitLog, instruments, reconfigured, Severity } from "./signals.ts";

/** The daemon and runtime versions reported by the kernel, shared with every host. */
export interface TelemetryVersions {
  daemonVersion: string;
  piVersion: string;
}

/** Which process the providers serve. */
export interface TelemetryProcess {
  versions: TelemetryVersions;
  /** `kernel`, `thread/<id>`, `workspace/<id>` or `user`. */
  host: string;
  /** Whether `console` lines become log records (in hosts: their plugins and features log with `console`). */
  bridgeConsole: boolean;
  /** Where an export failure is reported (never a log record: a failing collector would feed itself). */
  report(line: string): void;
}

interface Installed {
  key: string;
  shutdown(): Promise<void>;
  flush(): Promise<void>;
}

let installed: Installed | undefined;

/** The `console` methods as they were before any bridge. */
const CONSOLE = {
  debug: console.debug,
  log: console.log,
  info: console.info,
  warn: console.warn,
  error: console.error,
};

/** `console.warn` as it was before any bridge: for reports that must not become log records. */
export const reportToStderr = (line: string): void => CONSOLE.warn(line);

/**
 * Installs the providers of `config` in this process, replacing earlier ones (which are flushed and shut down), or
 * removes them (`undefined`). The same configuration again changes nothing.
 */
export async function configureTelemetry(
  config: TelemetryConfig | undefined,
  process: TelemetryProcess,
): Promise<void> {
  if (config === undefined) return shutdownTelemetry();
  const key = JSON.stringify([config, process.host, process.versions]);
  if (installed?.key === key) return;
  const previous = uninstall();
  reconfigured(config.includeContent, process.versions.daemonVersion);
  installed = install(config, process, key);
  // The observed gauges report from the first export on, whether or not anything was counted yet.
  instruments();
  await previous?.shutdown();
}

/** Detaches the old providers synchronously so their last export cannot race a new installation. */
function uninstall(): Installed | undefined {
  const previous = installed;
  installed = undefined;
  if (previous !== undefined) {
    trace.disable();
    metrics.disable();
    logs.disable();
    propagation.disable();
    context.disable();
    // Before a new bridge replaces it: restoring later would remove the new one.
    Object.assign(console, CONSOLE);
  }
  return previous;
}

/** Exports what the providers hold now. */
export async function flushTelemetry(): Promise<void> {
  await installed?.flush();
}

/** Flushes and removes the providers (shutting a provider down exports what it holds). */
export async function shutdownTelemetry(): Promise<void> {
  const previous = uninstall();
  if (previous !== undefined) {
    reconfigured(false);
    await previous.shutdown();
  }
}

function install(config: TelemetryConfig, process: TelemetryProcess, key: string): Installed {
  const slash = process.host.indexOf("/");
  const resource = resourceFromAttributes({
    "service.version": process.versions.daemonVersion,
    "omfp.pi.version": process.versions.piVersion,
    ...config.resourceAttributes,
    "service.name": config.serviceName,
    "omfp.host": process.host,
    "omfp.host.kind": slash < 0 ? process.host : process.host.slice(0, slash),
  });
  const stops: (() => Promise<void>)[] = [];
  const flushes: (() => Promise<void>)[] = [];
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  if (config.signals.includes("traces")) {
    const provider = new TracerProvider({
      resource,
      sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(config.sampling) }),
      spanProcessors: [new BatchSpanProcessor({ exporter: new OtlpSpanExporter(config, process.report) })],
    });
    trace.setGlobalTracerProvider(provider);
    stops.push(() => provider.shutdown());
    flushes.push(() => provider.forceFlush());
  }
  if (config.signals.includes("metrics")) {
    const provider = new MeterProvider({
      resource,
      readers: [
        new PeriodicExportingMetricReader({
          exporter: new OtlpMetricExporter(config, process.report),
          exportIntervalMillis: config.metricsIntervalMs,
          exportTimeoutMillis: Math.min(config.metricsIntervalMs, 30_000),
        }),
      ],
    });
    metrics.setGlobalMeterProvider(provider);
    stops.push(() => provider.shutdown());
    flushes.push(() => provider.forceFlush());
  }
  if (config.signals.includes("logs")) {
    const provider = new LoggerProvider({
      resource,
      processors: [new BatchLogRecordProcessor({ exporter: new OtlpLogExporter(config, process.report) })],
    });
    logs.setGlobalLoggerProvider(provider);
    stops.push(() => provider.shutdown());
    flushes.push(() => provider.forceFlush());
    if (process.bridgeConsole) bridgeConsole();
  }
  return {
    key,
    // A provider's failure must not stop the others; the exporters report theirs through `report` (`otlp.ts`).
    shutdown: async () => {
      await Promise.all(stops.map((stop) => stop().catch(() => {})));
    },
    flush: async () => {
      await Promise.all(flushes.map((flush) => flush().catch(() => {})));
    },
  };
}

/** Makes each `console` line also a log record, until the next reconfiguration restores `console`. */
function bridgeConsole(): void {
  const severities = {
    debug: Severity.debug,
    log: Severity.info,
    info: Severity.info,
    warn: Severity.warn,
    error: Severity.error,
  } as const;
  for (const name of Object.keys(severities) as (keyof typeof severities)[]) {
    const original = CONSOLE[name];
    console[name] = (...args: unknown[]) => {
      original(...args);
      emitLog(args.map((arg) => (typeof arg === "string" ? arg : Bun.inspect(arg))).join(" "), severities[name]);
    };
  }
}
