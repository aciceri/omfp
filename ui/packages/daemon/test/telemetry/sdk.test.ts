// The SDK of one process: sampling, `console` lines as log records, export failures reported once, the same
// configuration applied twice changing nothing.

import { afterEach, expect, test } from "bun:test";
import { trace } from "@opentelemetry/api";
import { telemetryConfig } from "../../src/telemetry/config.ts";
import { configureTelemetry, flushTelemetry, reportToStderr, shutdownTelemetry } from "../../src/telemetry/sdk.ts";
import { Collector, TEST_VERSIONS } from "./collector.ts";

let collector: Collector | undefined;

afterEach(async () => {
  await shutdownTelemetry();
  collector?.stop();
});

// spec: DMN-1260
test("sampling 0 keeps no trace; sampling 1 keeps them all", async () => {
  collector = new Collector();
  const at = (sampling: number) =>
    telemetryConfig({ endpoint: collector?.endpoint ?? "", protocol: "http/json", sampling });
  const process = { host: "kernel", versions: TEST_VERSIONS, bridgeConsole: false, report: reportToStderr };
  await configureTelemetry(at(0), process);
  trace.getTracer("test").startSpan("dropped").end();
  await flushTelemetry();
  await configureTelemetry(at(1), process);
  trace.getTracer("test").startSpan("kept").end();
  await flushTelemetry();
  expect(collector.spans.map((span) => span.name)).toEqual(["kept"]);
});

// spec: DMN-1265
test("in a host, console lines are also log records in the active span, until telemetry goes", async () => {
  collector = new Collector();
  const config = telemetryConfig({ endpoint: collector.endpoint, protocol: "http/json", signals: ["traces", "logs"] });
  const process = { host: "workspace/w1", versions: TEST_VERSIONS, bridgeConsole: true, report: reportToStderr };
  const original = console.info;
  await configureTelemetry(config, process);
  // The same configuration again changes nothing: the bridge stays.
  await configureTelemetry(config, process);
  expect(console.info).not.toBe(original);
  trace.getTracer("test").startActiveSpan("work", (active) => {
    console.info("bridged", { n: 1 });
    active.end();
  });
  // Another configuration keeps the bridge: the old one's removal does not take the new one.
  await configureTelemetry({ ...config, serviceName: "renamed" } as typeof config, process);
  expect(console.info).not.toBe(original);
  console.warn("still bridged");
  await shutdownTelemetry();
  console.info("after");
  expect(console.info).toBe(original);
  const [record] = collector.logs;
  expect(collector.logs.map((log) => log.body)).toEqual([`bridged ${Bun.inspect({ n: 1 })}`, "still bridged"]);
  expect(record?.body).toBe(`bridged ${Bun.inspect({ n: 1 })}`);
  expect(record?.severityNumber).toBe(9);
  expect(record?.resource).toMatchObject({ "omfp.host": "workspace/w1", "omfp.host.kind": "workspace" });
  expect(record?.traceId).toBe(collector.spans.find((each) => each.name === "work")?.traceId ?? "none");
  expect(collector.metrics).toEqual([]);
});

// spec: DMN-1260
test("a failing collector is reported once until it answers again", async () => {
  let failing = true;
  const posts: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      posts.push(request.headers.get("x-key") ?? "");
      return new Response(null, { status: failing ? 503 : 200 });
    },
  });
  const reports: string[] = [];
  try {
    const config = telemetryConfig({
      endpoint: `http://127.0.0.1:${server.port}/`,
      headers: { "x-key": "k" },
      signals: ["traces"],
    });
    await configureTelemetry(config, {
      host: "kernel",
      versions: TEST_VERSIONS,
      bridgeConsole: false,
      report: (line) => reports.push(line),
    });
    for (const ok of [false, false, true, false]) {
      failing = !ok;
      trace.getTracer("test").startSpan("s").end();
      await flushTelemetry();
    }
    expect(posts).toEqual(["k", "k", "k", "k"]);
    expect(reports).toEqual([
      `telemetry: exporting traces to http://127.0.0.1:${server.port}/v1/traces failed: HTTP 503`,
      `telemetry: exporting traces to http://127.0.0.1:${server.port}/v1/traces failed: HTTP 503`,
    ]);
  } finally {
    await shutdownTelemetry();
    void server.stop(true);
  }
});
