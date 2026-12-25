/** DMN-1763, DMN-1764. Import the shipping sources in an isolated tree with neither Pi package installed. */
import { expect, test } from "bun:test";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SwarmPlan, threadTopic } from "@omfp/protocol";
import { configured } from "./profiles.ts";
import { client, removeDir, testDaemon, until } from "./support.ts";

function independent() {
  const ui = mkdtempSync(join(tmpdir(), "omfp-native-install-"));
  const installed = resolve(import.meta.dir, "../..");
  const daemon = join(ui, "packages", "daemon");
  const modules = join(daemon, "node_modules");
  mkdirSync(modules, { recursive: true });
  symlinkSync(resolve(installed, "../app"), join(ui, "packages", "app"));
  copyFileSync(resolve(installed, "../../package.json"), join(ui, "package.json"));
  copyFileSync(join(installed, "package.json"), join(daemon, "package.json"));
  cpSync(join(installed, "src"), join(daemon, "src"), { recursive: true });
  for (const name of readdirSync(join(installed, "node_modules"))) {
    if (!name.startsWith(".") && name !== "@earendil-works")
      symlinkSync(join(installed, "node_modules", name), join(modules, name));
  }
  return {
    daemon,
    async load(): Promise<typeof import("../../src/index.ts")> {
      return import(pathToFileURL(join(daemon, "src", "index.ts")).href);
    },
    [Symbol.dispose]() {
      rmSync(ui, { recursive: true, force: true });
    },
  };
}

// spec: DMN-1763
test("loading the daemon and workspace declarations does not require either Pi SDK", async () => {
  using install = independent();
  expect(() => Bun.resolveSync("@earendil-works/pi-coding-agent", install.daemon)).toThrow();
  expect(() => Bun.resolveSync("@earendil-works/pi-ai", install.daemon)).toThrow();
  expect(typeof (await install.load()).startDaemon).toBe("function");
});

// spec: DMN-1764
test("without either Pi package a native thread changes a rule and keeps its session across restart", async () => {
  using install = independent();
  const { startDaemon } = await install.load();
  const f = configured();
  const { dir, dataDir, workspaces } = f.paths;
  f.write([{ ...f.codex, tools: "omfp" }]);
  const userInit = join(dir, "init.ts");
  writeFileSync(
    userInit,
    `export default ctx=>{
    ctx.settings({threads:{prewarm:1}});
    ctx.models.defineProvider("local", {baseUrl:"http://127.0.0.1:1", models:[{id:"old",name:"Previously used"}]});
    ctx.methods.define("credential",async () => (await ctx.auth.token("local")) ?? null);
    ctx.methods.define("rules",()=> "loaded");
    ctx.methods.define("lookup",async () => {
      try { await ctx.auth.voiceSearch("test",new AbortController().signal) }
      catch(error){return error.message}
    });
  }`,
  );
  const start = () => startDaemon({ dataDir, workspaces, configDir: dir, userInit });
  let daemon: Awaited<ReturnType<typeof start>> | undefined;
  let c: ReturnType<typeof client> | undefined;
  try {
    daemon = await start();
    c = client(daemon);
    const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
    expect(await c.call("user.call", { method: "credential", params: {} })).toBeNull();
    expect(await c.call("workspace.call", { workspaceId, method: "rules", params: {} })).toBe("loaded");
    expect(await c.call("user.call", { method: "lookup", params: {} })).toContain("requires the Pi model runtime");
    expect(c.model.supports("auth.login")).toBe(false);
    expect(c.model.supports("auth.status")).toBe(false);
    expect(c.model.supports("threads.create")).toBe(false);
    const refused = SwarmPlan({
      version: 1,
      requestId: "unavailable",
      workspaceId,
      access: "full",
      slots: 1,
      depth: 2,
      retries: 1,
      pool: [{ name: "pi", offer: "pi" }],
      tasks: [{ id: "one", goal: "report" }],
    });
    await expect(c.call("swarms.start", refused)).rejects.toThrow(/Pi is unavailable/);
    expect((await c.call("threads.list", {})).threads).toHaveLength(0);
    const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
    if (!profile) throw new Error("Missing native profile");
    const { id } = await c.call("harnesses.create", {
      workspaceId,
      offer: profile.offer,
      access: "full",
      prompt: "tool:edit",
      thinkingLevel: "low",
    });
    c.subscribe(threadTopic(id));
    await until(
      c,
      "a settled install",
      (m) => m.thread(id)?.state.transcript.length === 2 && m.thread(id)?.state.settled === true,
    );
    const sessionId = c.model.thread(id)?.state.session?.session_id;
    expect(sessionId).toBeTruthy();
    expect(await c.call("thread.state", { threadId: id })).toMatchObject({ thinkingLevel: "low" });
    await c.call("thread.set_thinking", { threadId: id, level: "high" });
    expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain(`fresh for ${id}`);
    expect(await c.call("workspace.call", { workspaceId, method: "board" })).toBe("ready");
    c.close();
    await daemon.stop();
    daemon = undefined;
    daemon = await start();
    c = client(daemon);
    c.subscribe(threadTopic(id));
    expect(await c.call("thread.state", { threadId: id })).toMatchObject({ thinkingLevel: "high" });
    await c.call("thread.prompt", { threadId: id, text: "follow" });
    await until(
      c,
      "a resumed native session",
      (m) => m.thread(id)?.state.transcript.length === 6 && m.thread(id)?.state.settled === true,
    );
    expect(c.model.thread(id)?.state.session?.session_id).toBe(sessionId);
    expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain("reply follow");
    expect(existsSync(join(dataDir, "pi-agent"))).toBe(false);
  } finally {
    c?.close();
    await daemon?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

// spec: DMN-1764
test("disabling Pi preserves old threads without attempting a new turn or rebinding them", async () => {
  let t = await testDaemon();
  let c = client(t.daemon);
  try {
    const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
    const { id } = await c.call("threads.create", { workspace: { id: workspaceId }, title: "Existing" });
    c.close();
    await t.stop();
    t = await testDaemon({ pi: false }, t);
    c = client(t.daemon);
    await expect(c.call("thread.prompt", { threadId: id, text: "do not start" })).rejects.toThrow(/Pi is unavailable/);
    const [saved] = (await c.call("threads.list", {})).threads;
    expect(saved).toMatchObject({ id, title: "Existing", agentMethods: [], process: { state: "stopped" } });
    expect(saved?.harness).toBeUndefined();
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
});

// spec: ARC-014
test("kernel and shared agent contracts import no concrete runtime", () => {
  const read = new Bun.Transpiler({ loader: "ts" });
  const dependencies: string[] = [];
  for (const name of ["kernel", "agent"]) {
    const directory = resolve(import.meta.dir, "../../src", name);
    for (const file of readdirSync(directory).filter((file) => file.endsWith(".ts"))) {
      const code = readFileSync(join(directory, file), "utf8");
      for (const { path } of read.scanImports(code)) {
        if (path.startsWith("@earendil-works/") || path.startsWith("../pi/") || path.startsWith("../native/"))
          dependencies.push(`${name}/${file} imports ${path}`);
      }
    }
  }
  expect(dependencies).toEqual([]);
});
