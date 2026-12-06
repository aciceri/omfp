// OpenTelemetry through the whole daemon with its real hosts (pi sessions on the scripted model of `faux-tools.ts`),
// exporting to an in-process OTLP collector on loopback: one prompt is one trace across the kernel, the thread host,
// its subagent's thread host and the workspace host, with GenAI attributes, metrics and log records; content only
// with `includeContent`; the Langfuse preset; nothing at all without the setting.

import { afterEach, expect, test } from "bun:test";
import { jobTopic } from "@omfp/protocol";
import { type Agents, agents, answer, callRaw, callTools, newThread, prompt } from "../agents/support.ts";
import { until } from "../kernel/support.ts";
import { type CollectedSpan, Collector } from "./collector.ts";

const WORKSPACE_INIT = `
export default (ctx) => {
  ctx.agents.tool({
    name: "probe",
    description: "Probes.",
    parameters: { type: "object", properties: {} },
    readOnly: true,
    run() {
      console.warn("probe ran");
      return { content: [{ type: "text", text: "probed" }] };
    },
  });
  ctx.agents.uri("memo", { description: "Memos.", read: (uri) => "memo " + uri });
};
`;

const collectors: Collector[] = [];
const running: Agents[] = [];

afterEach(async () => {
  for (const a of running.splice(0)) await a.cleanup().catch(() => {});
  for (const collector of collectors.splice(0)) collector.stop();
});

/** A collector and a daemon whose user init file is `userInit` (`ENDPOINT` replaced by the collector's). */
async function daemon(userInit: string): Promise<{ a: Agents; collector: Collector }> {
  const collector = new Collector();
  collectors.push(collector);
  const a = await agents(
    { ".omfp/init.ts": WORKSPACE_INIT },
    { userInit: userInit.replaceAll("ENDPOINT", JSON.stringify(collector.endpoint)) },
  );
  running.push(a);
  // The user host's declarations, telemetry included, apply before the first thread starts.
  await a.client.call("settings.get", {});
  return { a, collector };
}

/** Stops the daemon: every host and the kernel export what they hold. */
async function stop(a: Agents): Promise<void> {
  running.splice(running.indexOf(a), 1);
  await a.cleanup();
}

/** `span`'s ancestors, nearest first, across every process's spans. */
function ancestors(spans: readonly CollectedSpan[], span: CollectedSpan): CollectedSpan[] {
  const byId = new Map(spans.map((each) => [each.spanId, each]));
  const out: CollectedSpan[] = [];
  for (let parent = byId.get(span.parentSpanId); parent !== undefined; parent = byId.get(parent.parentSpanId)) {
    out.push(parent);
  }
  return out;
}

function one(spans: readonly CollectedSpan[], what: string, match: (span: CollectedSpan) => boolean): CollectedSpan {
  const found = spans.filter(match);
  if (found.length === 0) throw new Error(`no ${what} among ${spans.map((span) => span.name).join(", ")}`);
  return found[0] as CollectedSpan;
}

// spec: DMN-1260, DMN-1261, DMN-1262, DMN-1263, DMN-1264, DMN-1265, DMN-1266, DMN-1267, DMN-1268, DMN-1269, DMN-1270, DMN-1455
test("one prompt is one trace across the kernel and its hosts, with GenAI spans, metrics and log records", async () => {
  const { a, collector } = await daemon(`
import { otlp } from "@omfp/otel";
export default (ctx) => {
  ctx.plugin(otlp({
    endpoint: ENDPOINT,
    protocol: "http/json",
    serviceName: "omfp-test",
    metricsIntervalMs: 100,
    resourceAttributes: { "deployment.environment": "test" },
  }));
};
`);
  // The setting never reaches the windows: its headers may hold credentials.
  expect(Object.keys(await a.client.call("settings.get", {}))).not.toContain("telemetry");
  const thread = await newThread(a);
  const results = await callTools(a, thread, [
    { name: "probe", args: {} },
    { name: "read", args: { path: "memo://note" } },
    { name: "task", args: { tasks: [{ task: "child work", name: "Child" }] } },
  ]);
  expect(results.map(({ name, isError }) => [name, isError])).toEqual([
    ["probe", false],
    ["read", false],
    ["task", false],
  ]);
  // The child's result wakes the parent once the child ended.
  await answer(a, thread, "you said Subagent", 0);
  const job = await a.client.call("jobs.start", { workspaceId: a.workspaceId, command: "exit 3" });
  a.client.subscribe(jobTopic(job.id));
  await until(a.client, "the job to exit", (model) => model.jobs.get(job.id)?.job.status.state === "exited");
  await expect(callRaw(a, "settings.set", { ui: { fontSize: 99 } })).rejects.toThrow("fontSize");
  const connection = a.client.model.connection;
  if (connection.kind !== "connected") throw new Error("the window is not connected");
  const { daemon: daemonVersion, omp: runtime } = connection.hello;
  await stop(a);

  expect(daemonVersion).not.toBe("");
  expect(runtime).toMatch(/^pi .+/);
  const items = [...collector.spans, ...collector.metrics, ...collector.logs];
  expect(new Set(items.map((item) => item.resource["omfp.host.kind"]))).toEqual(
    new Set(["kernel", "user", "workspace", "thread"]),
  );
  for (const item of items) {
    expect(item.resource).toMatchObject({ "service.version": daemonVersion, "omfp.pi.version": runtime.slice(3) });
    expect(item.scope).toMatchObject({ name: "omfp", version: daemonVersion });
  }

  const spans = collector.spans;
  const rpc = one(
    spans,
    "the window's thread.prompt",
    (span) => span.name === "thread.prompt" && span.resource["omfp.host"] === "kernel" && span.kind === 2,
  );
  expect(rpc.attributes).toMatchObject({
    "rpc.method": "thread.prompt",
    "omfp.client": "agents-test",
    "omfp.client.kind": "window",
  });
  expect(rpc.resource).toMatchObject({ "service.name": "omfp-test", "deployment.environment": "test" });
  const trace = spans.filter((span) => span.traceId === rpc.traceId);
  const turn = one(
    trace,
    "the turn",
    (span) => span.name === "invoke_agent omfp" && ancestors(spans, span).includes(rpc),
  );
  expect(turn.resource["omfp.host"]).toBe(`thread/${thread}`);
  expect(turn.attributes).toMatchObject({ "gen_ai.operation.name": "invoke_agent", "omfp.thread.id": thread });
  // The thread host's server span of the call is the kernel's client span's child, through `traceparent`.
  expect(ancestors(spans, turn).map((span) => [span.name, span.resource["omfp.host"]])).toEqual([
    ["thread.prompt", `thread/${thread}`],
    ["thread.prompt", "kernel"],
    ["thread.prompt", "kernel"],
  ]);
  // The tool calls' request and the one answering their results.
  const chats = trace.filter((span) => span.parentSpanId === turn.spanId && span.name === "chat faux-1");
  expect(chats.length).toBe(2);
  for (const chat of chats) {
    expect(chat.attributes).toMatchObject({
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": "faux",
      "gen_ai.request.model": "faux-1",
      "gen_ai.response.model": "faux-1",
      "gen_ai.usage.input_tokens": expect.any(Number),
      "gen_ai.usage.output_tokens": expect.any(Number),
      "omfp.cost.usd": 0,
    });
  }
  expect(turn.attributes).toMatchObject({ "omfp.model.requests": 2 });
  // No prompt, reply, argument or result without `includeContent`.
  const content = ["gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.tool.call.arguments"];
  expect(spans.filter((span) => content.some((key) => key in span.attributes))).toEqual([]);

  const probe = one(trace, "the probe call", (span) => span.name === "execute_tool probe");
  expect(probe.attributes).toMatchObject({ "gen_ai.tool.name": "probe", "omfp.approval.decision": "allow" });
  expect(ancestors(spans, probe)[0]).toBe(turn);
  const approval = one(
    trace,
    "the probe's approval",
    (span) => span.name === "approval" && span.parentSpanId === probe.spanId,
  );
  expect(approval.attributes).toMatchObject({ "omfp.approval.decision": "allow", "omfp.approval.asked": false });
  const toolRun = one(trace, "the plugin tool's run", (span) => span.name === "workspace.tool_run" && span.kind === 2);
  expect(toolRun.resource["omfp.host"]).toBe(`workspace/${a.workspaceId}`);
  expect(ancestors(spans, toolRun)).toContain(probe);
  const read = one(trace, "the read call", (span) => span.name === "execute_tool read");
  const uriRead = one(trace, "the URI read", (span) => span.name === "workspace.uri_read" && span.kind === 2);
  expect(ancestors(spans, uriRead)).toContain(read);

  // The subagent's turn runs in its own thread host, under the parent's `task` call.
  const task = one(trace, "the task call", (span) => span.name === "execute_tool task");
  const child = one(
    spans,
    "the child's turn",
    (span) => span.name === "invoke_agent task" && ancestors(spans, span).includes(task),
  );
  expect(child.traceId).toBe(rpc.traceId);
  expect(child.resource["omfp.host"]).not.toBe(`thread/${thread}`);
  expect(child.attributes).toMatchObject({ "omfp.thread.depth": 1 });

  // The thread host started for the thread, and stopped with the daemon.
  expect(spans.some((span) => span.name === "host.start" && span.attributes["omfp.host"] === `thread/${thread}`)).toBe(
    true,
  );
  expect(spans.some((span) => span.name === "host.stop" && span.attributes["omfp.host"] === `thread/${thread}`)).toBe(
    true,
  );

  const failedJob = one(spans, "the job", (span) => span.name === "job" && span.attributes["omfp.job.id"] === job.id);
  expect(failedJob.attributes).toMatchObject({ "omfp.job.outcome": "failed", "process.exit.code": 3 });
  expect(failedJob.status).toBe(2);
  const refused = one(spans, "the refused settings.set", (span) => span.name === "settings.set");
  expect(refused.attributes["error.type"]).toBe("bad_request");
  expect(refused.status).toBe(2);

  const probed = collector.logs.find((log) => log.body === "probe ran");
  expect(probed?.traceId).toBe(rpc.traceId);
  expect(probed?.resource["omfp.host"]).toBe(`workspace/${a.workspaceId}`);

  const metrics = new Set(collector.metrics.map((metric) => metric.name));
  for (const name of [
    "omfp.hosts.active",
    "omfp.threads.active",
    "omfp.model.requests",
    "omfp.model.tokens",
    "omfp.model.cost",
    "gen_ai.client.operation.duration",
    "omfp.tool.duration",
    "omfp.errors",
    "omfp.job.runs",
  ]) {
    expect(metrics).toContain(name);
  }
  const requests = collector.metrics.find((metric) => metric.name === "omfp.model.requests");
  expect(requests?.points[0]).toMatchObject({ "gen_ai.provider.name": "faux", "gen_ai.request.model": "faux-1" });
}, 60_000);

// spec: DMN-1266, DMN-1267, DMN-1455
test("with includeContent the spans carry the prompt, the reply, and the tool's arguments and result", async () => {
  const { a, collector } = await daemon(`
export default (ctx) => {
  ctx.settings({ telemetry: {
    endpoint: ENDPOINT,
    protocol: "http/json",
    includeContent: true,
    resourceAttributes: { "service.version": "custom-omfp", "omfp.pi.version": "custom-pi" },
  } });
};
`);
  const thread = await newThread(a);
  await callTools(a, thread, [{ name: "probe", args: {} }]);
  await answer(a, thread, "you said hello there", await prompt(a, thread, "hello there"));
  const connection = a.client.model.connection;
  if (connection.kind !== "connected") throw new Error("the window is not connected");
  const daemonVersion = connection.hello.daemon;
  await stop(a);

  for (const item of [...collector.spans, ...collector.metrics, ...collector.logs]) {
    expect(item.resource).toMatchObject({ "service.version": "custom-omfp", "omfp.pi.version": "custom-pi" });
    expect(item.scope).toMatchObject({ name: "omfp", version: daemonVersion });
  }

  const chat = one(collector.spans, "the hello reply", (span) =>
    String(span.attributes["gen_ai.output.messages"]).includes("you said hello there"),
  );
  expect(chat.name).toBe("chat faux-1");
  expect(JSON.parse(String(chat.attributes["gen_ai.input.messages"])).at(-1)).toEqual({
    role: "user",
    parts: [{ type: "text", content: "hello there" }],
  });
  const turn = one(collector.spans, "the hello turn", (span) => span.spanId === chat.parentSpanId);
  expect(JSON.parse(String(turn.attributes["gen_ai.input.messages"]))).toEqual([
    { role: "user", parts: [{ type: "text", content: "hello there" }] },
  ]);
  const probe = one(collector.spans, "the probe call", (span) => span.name === "execute_tool probe");
  expect(probe.attributes).toMatchObject({ "gen_ai.tool.call.arguments": "{}", "gen_ai.tool.call.result": "probed" });
}, 60_000);

// spec: DMN-1269
test("the Langfuse preset posts traces only, as OTLP protobuf, with the key pair's Basic authorization", async () => {
  const { a, collector } = await daemon(`
import { langfuse } from "@omfp/otel";
export default (ctx) => {
  ctx.plugin(langfuse({ host: ENDPOINT, publicKey: "pk-lf-1", secretKey: "sk-lf-2" }));
};
`);
  const thread = await newThread(a);
  await answer(a, thread, "you said hi", await prompt(a, thread, "hi"));
  await stop(a);
  expect(collector.posts.length).toBeGreaterThan(0);
  expect(
    new Set(collector.posts.map(({ path, contentType, authorization }) => `${path} ${contentType} ${authorization}`)),
  ).toEqual(new Set([`/api/public/otel/v1/traces application/x-protobuf Basic ${btoa("pk-lf-1:sk-lf-2")}`]));
}, 60_000);

// spec: DMN-1260
test("without the telemetry setting nothing is sent", async () => {
  const { a, collector } = await daemon(`export default (ctx) => { ctx.settings({ ui: { density: "compact" } }); };`);
  const thread = await newThread(a);
  await answer(a, thread, "you said quiet", await prompt(a, thread, "quiet"));
  await stop(a);
  expect(collector.posts).toEqual([]);
}, 60_000);
