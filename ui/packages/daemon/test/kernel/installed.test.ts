/** Optional mixed installed-harness exercise through the real daemon and local HTTP models (DMN-1731, DMN-1732). */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SwarmPlan, swarmStatus } from "@omfp/protocol";
import type { Invocation } from "../../src/native/tools.ts";
import { claudeEnvironment, claudeReply, codexReply, configureCodex } from "../fixtures/local-provider.ts";
import { configured, waitFor } from "./profiles.ts";
import { client, removeDir, testDaemon, within } from "./support.ts";

const binary = process.env.OMFP_TEST_CLAUDE;
const sdk = process.env.OMFP_TEST_CLAUDE_SDK;
const codex = process.env.OMFP_TEST_CODEX;
const code = `ctx.methods.define("board",()=> "ready");
ctx.agents.tool({name:"review",description:"Review",parameters:{type:"object",properties:{},additionalProperties:false},
run:(_,call)=>({content:[{type:"text",text:"reviewed-by-"+call.threadId}]})});
return "installed";`;

function installation() {
  const f = configured();
  const endpoints: { stop(close: boolean): Promise<void> }[] = [];
  let t: Awaited<ReturnType<typeof testDaemon>> | undefined;
  let c: ReturnType<typeof client> | undefined;
  return {
    ...f,
    model(fetch: (req: Request) => Promise<Response>) {
      const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
      endpoints.push(http);
      if (!http.port) throw new Error("The local model fixture needs a loopback port.");
      return http.port;
    },
    claudeProfile(home: string, port: number, installation = sdk) {
      if (!binary || !installation) throw new Error("Missing test installation");
      mkdirSync(join(home, ".claude"));
      writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ env: claudeEnvironment(port) }));
      return { ...f.claude, home, login: undefined, command: [binary], sdk: installation, model: "claude-sonnet-4-6" };
    },
    async open() {
      t = await testDaemon(
        {
          pi: false,
          configDir: f.paths.dir,
          workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
          timing: { deadlineMs: 15000, heartbeatMs: 5000, maxRestarts: 1, restartWindowMs: 30000 },
        },
        f.paths,
      );
      c = client(t.daemon);
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      expect(c.model.supports("threads.create")).toBe(false);
      const { profiles } = await c.call("harnesses.list", { workspaceId });
      const pool = profiles.map((p) => ({ name: p.identity.id, offer: p.offer }));
      return { c, workspaceId, pool };
    },
    reconnect() {
      if (!t) throw new Error("Start the test daemon before reconnecting.");
      c?.close();
      c = client(t.daemon);
      return c;
    },
    async [Symbol.asyncDispose]() {
      c?.close();
      try {
        await t?.stop();
      } finally {
        await Promise.all(endpoints.map((p) => p.stop(true)));
        removeDir(f.paths);
      }
    },
  };
}

// Look for the tool's return value in the next model input. The thread id is never in the install code.
function reviewer(install: boolean) {
  const steps = install ? ["list", "install", "list", "review", "result"] : ["list", "review", "result"];
  let reviewedBy: string | undefined;
  return {
    advance(body: string): Invocation | undefined {
      // Both protocols quote the JSON tool result inside a model input.
      const raw = body.replaceAll("\\", "");
      const step = steps.shift();
      if (step === "list") return { name: "omfp_catalog" };
      if (step === "result") reviewedBy = /reviewed-by-([A-Z0-9]{26})/.exec(raw)?.[1];
      if (step !== "install" && step !== "review") return;
      const activation = Array.from(raw.matchAll(/"activation":"([a-f0-9-]{36})","pool":/g), (m) => m[1]).at(-1);
      if (!activation)
        throw new Error("The agent did not receive a swarm catalog. The test cannot run a workspace tool.");
      return step === "install"
        ? { name: "omfp_eval", input: { activation, name: "setup", code } }
        : { name: "omfp_call", input: { activation, name: "review", args: {} } };
    },
    get thread() {
      return reviewedBy;
    },
  };
}

// spec: DMN-1731, DMN-1732, DMN-1737, DMN-1784, AGT-535
test.skipIf(!codex || !binary || !sdk)(
  "installed Codex and Claude share a live workspace rule and finish five tasks with Pi disabled",
  async () => {
    if (!codex || !binary || !sdk) throw new Error("Missing test installation");
    await using f = installation();
    const lead = reviewer(true),
      writer = reviewer(false);
    let requests = 0;
    const port = f.model(async (req) => {
      const path = new URL(req.url).pathname;
      if (req.method !== "POST") return new Response(null, { status: 404 });
      const body = await req.text();
      if (!body.includes("fixture-") || ++requests > 24) return new Response(null, { status: 400 });
      if (path === "/v1/messages")
        return claudeReply(requests, body.includes("fixture-queue") ? writer.advance(body) : undefined);
      if (path === "/v1/responses")
        return codexReply(requests, body.includes("fixture-lead") ? lead.advance(body) : undefined);
      return new Response(null, { status: 404 });
    });
    mkdirSync(join(f.codex.home, ".codex"));
    configureCodex(f.codex.home, join(f.paths.dir, "alpha"), port);
    f.write([
      { ...f.codex, login: undefined, tools: "omfp", command: [codex] },
      { ...f.claudeProfile(f.claude.home, port), tools: "omfp" },
    ]);
    const { c, workspaceId, pool } = await f.open();
    const plan = SwarmPlan({
      version: 1,
      requestId: "installed",
      workspaceId,
      access: "full",
      slots: 1,
      depth: 2,
      retries: 0,
      pool,
      tasks: [
        { id: "lead", goal: "fixture-lead", on: "Home" },
        { id: "queue", goal: "fixture-queue", parent: "lead", on: "Work" },
        { id: "panel", goal: "fixture-panel", parent: "lead", on: "Home" },
        { id: "rq", goal: "fixture-check-queue", parent: "queue", on: "Home" },
        { id: "rp", goal: "fixture-check-panel", parent: "panel", on: "Work" },
      ],
    });
    const run = await c.call("swarms.start", plan);
    const other = f.reconnect();
    const final = await waitFor(
      other,
      run.runId,
      (view) => ["done", "incomplete", "stopped"].includes(swarmStatus(view)),
      60000,
    );
    expect(swarmStatus(final)).toBe("done");
    expect(final.jobs.map((j) => j.attempt)).toEqual([2, 2, 2, 1, 1]);
    const owners = final.jobs.map((j) => j.step.at?.threadId);
    expect(new Set(owners).size).toBe(5);
    expect([lead.thread, writer.thread]).toEqual(owners.slice(0, 2));
    expect(await other.call("workspace.call", { workspaceId, method: "board", params: {} })).toBe("ready");
  },
  90000,
);

// spec: DMN-1732, DMN-1750
test.skipIf(!binary || !sdk)(
  "two Claude homes balance new work in both directions and keep a pinned child on the busy account",
  async () => {
    for (const busy of ["Work", "Home"] as const) {
      await using f = installation();
      const free = busy === "Work" ? "Home" : "Work";
      const receive = Promise.withResolvers<void>(),
        finish = Promise.withResolvers<void>();
      function seat(id: "Work" | "Home", home: string, account: string) {
        const events: string[] = [];
        const port = f.model(async (req) => {
          const body = await req.text();
          if (req.method !== "POST" || new URL(req.url).pathname !== "/v1/messages" || !body.includes("fixture-"))
            return new Response(null, { status: 400 });
          const label = body.match(/fixture-(hold|open|fixed)/)?.[1] ?? "unexpected";
          events.push(label);
          if (label === "hold") {
            receive.resolve();
            await finish.promise;
          }
          return claudeReply(events.length);
        });
        const installation = id === "Home" ? process.env.OMFP_TEST_CLAUDE_HOME_SDK : sdk;
        return { events, profile: { ...f.claudeProfile(home, port, installation), id, account } };
      }
      const seats = { Work: seat("Work", f.claude.home, "office"), Home: seat("Home", f.codex.home, "personal") };
      f.write([seats[busy].profile, seats[free].profile]);
      const { c, workspaceId, pool } = await f.open();
      const first = pool.find((p) => p.name === busy);
      if (!first) throw new Error("The busy account must have a test profile.");
      try {
        const owner = await c.call("harnesses.create", {
          workspaceId,
          offer: first.offer,
          access: "full",
          prompt: "fixture-hold",
        });
        expect(owner.harness?.account).toBe(seats[busy].profile.account);
        await within("original Claude work", receive.promise, undefined, 25000);
        const plan = SwarmPlan({
          version: 1,
          requestId: "routing",
          workspaceId,
          access: "full",
          slots: 1,
          depth: 1,
          retries: 0,
          pool,
          tasks: [
            { id: "lead", goal: "fixture-open" },
            { id: "audit", goal: "fixture-fixed", on: busy, parent: "lead" },
          ],
        });
        const { runId } = await c.call("swarms.start", plan);
        const waiting = await waitFor(
          c,
          runId,
          (v) => v.jobs[0]?.step.kind === "waiting" || swarmStatus(v) === "incomplete",
          25000,
        );
        expect(waiting.jobs[0]?.step.at?.member).toBe(free);
        expect(waiting.jobs[1]?.attempt).toBe(0);
        expect(seats[free].events).toEqual(["open"]);
        expect(seats[busy].events).toEqual(["hold"]);
        finish.resolve();
        const result = await waitFor(c, runId, (v) => ["done", "incomplete"].includes(swarmStatus(v)), 30000);
        expect(swarmStatus(result)).toBe("done");
        expect(result.jobs[0]?.step.at).toEqual(waiting.jobs[0]?.step.at);
        expect(result.jobs[1]?.step.at?.member).toBe(busy);
        expect(result.jobs[1]?.step.at?.threadId).not.toBe(owner.id);
        expect(seats[busy].events).toEqual(["hold", "fixed"]);
        expect(seats[free].events).toEqual(["open", "open"]);
      } finally {
        finish.resolve();
      }
    }
  },
  120000,
);
