// Telemetry of the kernel's ports and registry in this test's process: the trace context a frame carries, the client
// and server spans of a call, a notice handled in its sender's span, the last call before a port closes, the method
// registry's spans and error counts, and the hub handing the configuration to hosts.

import { afterEach, expect, test } from "bun:test";
import { context, trace } from "@opentelemetry/api";
import type { CallContext } from "../../src/kernel/context.ts";
import { Methods } from "../../src/kernel/registry.ts";
import { Endpoint, RpcFailure, type RpcFrame } from "../../src/rpc.ts";
import { telemetryConfig } from "../../src/telemetry/config.ts";
import { FLUSH_METHOD, serveTelemetry, TELEMETRY_NOTICE, TelemetryHub } from "../../src/telemetry/hosts.ts";
import { configureTelemetry, reportToStderr, shutdownTelemetry } from "../../src/telemetry/sdk.ts";
import { Collector, TEST_VERSIONS } from "../telemetry/collector.ts";

let collector: Collector | undefined;

afterEach(async () => {
  await shutdownTelemetry();
  collector?.stop();
});

async function on(): Promise<Collector> {
  collector = new Collector();
  const config = telemetryConfig({ endpoint: collector.endpoint, protocol: "http/json" });
  await configureTelemetry(config, {
    host: "kernel",
    versions: TEST_VERSIONS,
    bridgeConsole: false,
    report: reportToStderr,
  });
  return collector;
}

/** Two endpoints wired to each other; `frames` has what each side sent, in order. */
function connected() {
  const frames: { from: "caller" | "callee"; frame: RpcFrame }[] = [];
  const caller: Endpoint = new Endpoint({
    postMessage: (message) => {
      frames.push({ from: "caller", frame: message as RpcFrame });
      queueMicrotask(() => callee.receive(structuredClone(message)));
    },
  });
  const callee: Endpoint = new Endpoint({
    postMessage: (message) => {
      frames.push({ from: "callee", frame: message as RpcFrame });
      queueMicrotask(() => caller.receive(structuredClone(message)));
    },
  });
  return { caller, callee, frames };
}

const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/;

// spec: DMN-1263
test("a call is a client span whose traceparent makes the answering side's server span its child", async () => {
  const out = await on();
  const { caller, callee, frames } = connected();
  let inHandler: string | undefined;
  callee.handle("work", () => {
    inHandler = trace.getActiveSpan()?.spanContext().spanId;
    return "done";
  });
  callee.handle("fail", () => {
    throw new RpcFailure("conflict", "busy");
  });
  callee.handle("ping", () => trace.getActiveSpan()?.spanContext().spanId ?? null);
  let noticed: string | undefined;
  callee.onNotice("hello", () => {
    noticed = trace.getActiveSpan()?.spanContext().traceId;
  });
  const outer = trace.getTracer("test").startSpan("outer");
  await context.with(trace.setSpan(context.active(), outer), async () => {
    expect(await caller.call("work", null)).toBe("done");
    await expect(caller.call("fail", null)).rejects.toThrow("busy");
    await expect(caller.call("missing", null)).rejects.toThrow("no method missing");
    expect(await caller.call("ping", null)).toBeNull();
    caller.notify("hello", null);
  });
  outer.end();
  await Promise.resolve();
  await shutdownTelemetry();

  const calls = frames.filter(({ frame }) => frame.rpc === "call").map(({ frame }) => frame);
  expect(
    calls.map((frame) =>
      frame.rpc === "call" ? [frame.method, TRACEPARENT.test(frame.trace?.traceparent ?? "")] : [],
    ),
  ).toEqual([
    ["work", true],
    ["fail", true],
    ["missing", true],
    ["ping", false],
  ]);
  const notice = frames.find(({ frame }) => frame.rpc === "notice")?.frame;
  expect(notice?.rpc === "notice" && TRACEPARENT.test(notice.trace?.traceparent ?? "")).toBe(true);
  expect(noticed).toBe(outer.spanContext().traceId);

  const spans = out.spans;
  const client = spans.find((span) => span.name === "work" && span.kind === 3);
  const server = spans.find((span) => span.name === "work" && span.kind === 2);
  expect(client?.parentSpanId).toBe(outer.spanContext().spanId);
  expect(server?.parentSpanId).toBe(client?.spanId);
  expect(inHandler).toBe(server?.spanId);
  expect(server?.attributes).toEqual({ "rpc.system": "omfp.host", "rpc.method": "work" });
  const failed = spans.filter((span) => span.name === "fail");
  expect(failed.map((span) => [span.kind, span.status, span.attributes["error.type"]])).toEqual([
    [2, 2, "conflict"],
    [3, 2, "conflict"],
  ]);
  expect(spans.filter((span) => span.name === "missing").map((span) => span.attributes["error.type"])).toEqual([
    "not_found",
  ]);
  expect(spans.some((span) => span.name === "ping")).toBe(false);
});

// spec: DMN-1263
test("without telemetry, frames carry no trace context", async () => {
  const { caller, callee, frames } = connected();
  callee.handle("work", () => "done");
  callee.onNotice("hello", () => {});
  await caller.call("work", null);
  caller.notify("hello", null);
  expect(frames.filter(({ frame }) => "trace" in frame)).toEqual([]);
});

// spec: DMN-1262
test("a method call is a server span with its caller; a failure counts in omfp.errors", async () => {
  const out = await on();
  const methods = new Methods(() => {});
  const heard: [string, unknown][] = [];
  methods.onCalled((name, _params, _call, error) => heard.push([name, error === undefined ? "ok" : "failed"]));
  methods.define("threads.list", () => trace.getActiveSpan()?.spanContext().spanId);
  const call: CallContext = { client: "thread/t1", connection: null, principal: { kind: "agent", threadId: "t1" } };
  const inside = await methods.call("threads.list", {}, call);
  await expect(methods.call("nope.method", {}, call)).rejects.toThrow("unknown method");
  await shutdownTelemetry();

  expect(heard).toEqual([
    ["threads.list", "ok"],
    ["nope.method", "failed"],
  ]);
  const listed = out.spans.find((span) => span.name === "threads.list");
  expect(inside).toBe(listed?.spanId);
  expect(listed?.kind).toBe(2);
  expect(listed?.status).toBe(0);
  expect(listed?.attributes).toEqual({
    "rpc.system": "omfp",
    "rpc.method": "threads.list",
    "omfp.client": "thread/t1",
    "omfp.client.kind": "agent",
  });
  const failed = out.spans.find((span) => span.name === "nope.method");
  expect([failed?.status, failed?.attributes["error.type"]]).toEqual([2, "bad_request"]);
  const errors = out.metrics.find((metric) => metric.name === "omfp.errors");
  expect(errors?.points).toEqual([{ "omfp.error.kind": "rpc", "error.type": "bad_request" }]);
});

// spec: DMN-1260, DMN-1264
test("the hub hands each host the configuration when it joins and at each change, and waits for their exports", async () => {
  const { caller: kernel, callee: host, frames } = connected();
  serveTelemetry(host);
  const hub = new TelemetryHub(TEST_VERSIONS, reportToStderr);
  const leave = hub.join(kernel, "workspace/w1");
  // Off: nothing to hand over, nothing to wait for.
  await hub.flushHosts();
  expect(hub.enabled).toBe(false);
  collector = new Collector();
  const config = telemetryConfig({ endpoint: collector.endpoint, protocol: "http/json", signals: ["traces"] });
  await hub.set(config);
  await hub.set(config);
  expect(hub.enabled).toBe(true);
  const { promise: flushed, resolve } = Promise.withResolvers<void>();
  let waited = false;
  hub.flushing(
    flushed.then(() => {
      waited = true;
    }),
  );
  queueMicrotask(resolve);
  await hub.flushHosts();
  expect(waited).toBe(true);
  hub.join(kernel, "workspace/w1");
  leave();
  await hub.set(undefined);
  await hub.shutdown();
  await hub.set(config);
  await hub.shutdown();

  const notices = frames.filter(({ frame }) => frame.rpc === "notice" && frame.name === TELEMETRY_NOTICE);
  expect(notices.map(({ frame }) => (frame.rpc === "notice" ? frame.payload : undefined))).toEqual([
    { config, host: "workspace/w1", versions: TEST_VERSIONS },
    { config, host: "workspace/w1", versions: TEST_VERSIONS },
  ]);
  const flushes = frames.filter(({ frame }) => frame.rpc === "call" && frame.method === FLUSH_METHOD);
  expect(flushes.length).toBe(1);
  expect(
    frames.some(({ from, frame }) => from === "callee" && frame.rpc === "result" && frame.ok && frame.value === null),
  ).toBe(true);
});
