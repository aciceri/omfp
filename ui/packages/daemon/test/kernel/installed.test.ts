/** Optional mixed installed-harness exercise through the real daemon and local HTTP models (DMN-1731, DMN-1732). */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SwarmPlan, swarmStatus } from "@omfp/protocol";
import type { Invocation } from "../../src/native/tools.ts";
import { claudeEnvironment, claudeReply, codexReply, configureCodex } from "../fixtures/local-provider.ts";
import { configured, waitFor } from "./profiles.ts";
import { client, removeDir, testDaemon } from "./support.ts";

const binary = process.env.OMFP_TEST_CLAUDE;
const sdk = process.env.OMFP_TEST_CLAUDE_SDK;
const codex = process.env.OMFP_TEST_CODEX;
const code = `ctx.methods.define("board",()=> "ready");
ctx.agents.tool({name:"review",description:"Review",parameters:{type:"object",properties:{},additionalProperties:false},
run:(_,call)=>({content:[{type:"text",text:"reviewed-by-"+call.threadId}]})});
return "installed";`;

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
    const f = configured();
    const lead = reviewer(true),
      writer = reviewer(false);
    let requests = 0;
    const provider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (req.method !== "POST") return new Response(null, { status: 404 });
        const body = await req.text();
        if (!body.includes("fixture-") || ++requests > 24) return new Response(null, { status: 400 });
        if (path === "/v1/messages")
          return claudeReply(requests, body.includes("fixture-queue") ? writer.advance(body) : undefined);
        if (path === "/v1/responses")
          return codexReply(requests, body.includes("fixture-lead") ? lead.advance(body) : undefined);
        return new Response(null, { status: 404 });
      },
    });
    const dir = f.paths.dir;
    let t: Awaited<ReturnType<typeof testDaemon>> | undefined;
    let c: ReturnType<typeof client> | undefined;
    try {
      if (!provider.port) throw new Error("The local model fixture needs a loopback port.");
      mkdirSync(join(f.claude.home, ".claude"));
      writeFileSync(
        join(f.claude.home, ".claude", "settings.json"),
        JSON.stringify({ env: claudeEnvironment(provider.port) }),
      );
      mkdirSync(join(f.codex.home, ".codex"));
      configureCodex(f.codex.home, join(dir, "alpha"), provider.port);
      f.write([
        { ...f.codex, login: undefined, tools: "omfp", command: [codex] },
        { ...f.claude, login: undefined, tools: "omfp", command: [binary], sdk, model: "claude-sonnet-4-6" },
      ]);
      t = await testDaemon(
        {
          pi: false,
          configDir: dir,
          workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
          timing: { deadlineMs: 15000, heartbeatMs: 5000, maxRestarts: 1, restartWindowMs: 30000 },
        },
        f.paths,
      );
      c = client(t.daemon);
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      expect(c.model.supports("threads.create")).toBe(false);
      const { profiles } = await c.call("harnesses.list", { workspaceId });
      const plan = SwarmPlan({
        version: 1,
        requestId: "installed",
        workspaceId,
        access: "full",
        slots: 1,
        depth: 2,
        retries: 0,
        pool: profiles.map((p) => ({ name: p.identity.id, offer: p.offer })),
        tasks: [
          { id: "lead", goal: "fixture-lead", on: "Home" },
          { id: "queue", goal: "fixture-queue", parent: "lead", on: "Work" },
          { id: "panel", goal: "fixture-panel", parent: "lead", on: "Home" },
          { id: "rq", goal: "fixture-check-queue", parent: "queue", on: "Home" },
          { id: "rp", goal: "fixture-check-panel", parent: "panel", on: "Work" },
        ],
      });
      const run = await c.call("swarms.start", plan);
      c.close();
      c = client(t.daemon);
      const final = await waitFor(
        c,
        run.runId,
        (view) => ["done", "incomplete", "stopped"].includes(swarmStatus(view)),
        60000,
      );
      expect(swarmStatus(final)).toBe("done");
      expect(final.jobs.map((j) => j.attempt)).toEqual([2, 2, 2, 1, 1]);
      const owners = final.jobs.map((j) => j.step.at?.threadId);
      expect(new Set(owners).size).toBe(5);
      expect([lead.thread, writer.thread]).toEqual(owners.slice(0, 2));
      expect(await c.call("workspace.call", { workspaceId, method: "board", params: {} })).toBe("ready");
    } finally {
      c?.close();
      try {
        await t?.stop();
      } finally {
        await provider.stop(true);
        removeDir(f.paths);
      }
    }
  },
  90000,
);
