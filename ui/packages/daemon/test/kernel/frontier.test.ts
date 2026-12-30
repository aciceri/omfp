/** L3. A window can review the plan-based default and submit that exact choice (DMN-2098, PRT-748). */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { configured } from "./profiles.ts";
import { client, removeDir } from "./support.ts";

const work = Object.freeze({
  profile: "Work",
  kind: "claude",
  account: "business",
  model: "claude-opus-5-6",
  remaining: 52,
});
const home = Object.freeze({
  profile: "Home",
  kind: "codex",
  account: "personal",
  model: "fixture-mini",
  remaining: 83.5,
});

async function fixture() {
  const f = configured();
  const init = join(f.paths.dir, "init.ts");
  const source = join(f.paths.dir, "reading.json");
  writeFileSync(
    init,
    `export default ctx => ctx.methods.define("harnesses.allowances", async () =>
    Bun.file(${JSON.stringify(source)}).json());`,
  );
  const preferences = (prefer: readonly string[], second: unknown = f.codex) =>
    writeFileSync(
      join(f.paths.dir, "harnesses.json"),
      JSON.stringify({
        version: 1,
        node: "local",
        profiles: [f.claude, second],
        prefer,
      }),
    );
  const reading = (models: readonly unknown[], at = Date.now(), version = 1) =>
    writeFileSync(source, JSON.stringify({ version, at, models }));
  preferences(["Work", "Home"]);
  reading([work, home]);
  const t = await f.launch(false, { userInit: init });
  const c = client(t.daemon);
  const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
  return {
    c,
    f,
    workspaceId,
    reading,
    preferences,
    source,
    list: () => c.call("harnesses.list", { workspaceId }),
    async [Symbol.asyncDispose]() {
      c.close();
      await t.stop();
      removeDir(t);
    },
  };
}

// spec: DMN-2098, PRT-748
test("only a named eligible profile with the same access, tools and login checks competes. Ties follow workspace order", async () => {
  await using t = await fixture();
  const first = await t.list();
  const [office, personal] = first.profiles;
  expect(first.defaultOffer).toBe(personal?.offer);
  expect(first.frontier).toEqual({ kind: "auto", model: home.model, remaining: home.remaining });
  expect(JSON.stringify(first)).not.toContain(work.model);
  for (const other of [
    { ...home, profile: "Elsewhere" },
    { ...home, account: "another" },
    { ...home, kind: "claude" },
    { ...home, remaining: 0 },
    { ...home, remaining: work.remaining },
  ]) {
    t.reading([other, work]);
    expect((await t.list()).defaultOffer).toBe(office?.offer);
  }
  t.reading([work, home]);
  t.preferences(["Work"]);
  expect((await t.list()).defaultOffer).toBe(office?.offer);
  t.f.write([t.f.claude, t.f.codex]);
  expect((await t.list()).frontier?.kind).toBe("choose");
  for (const changed of [{ access: "supervised" }, { tools: "omfp" }, { login: undefined }]) {
    t.preferences(["Work", "Home"], { ...t.f.codex, ...changed });
    expect((await t.list()).defaultOffer).toBe(office?.offer);
  }
  t.preferences(["Home", "Work"]);
  t.reading([work, { ...home, remaining: work.remaining }]);
  expect((await t.list()).defaultOffer).toBe(personal?.offer);
});

// spec: DMN-2098, PRT-748
test("empty, failed, stale, ambiguous or exhausted readings leave the accounts available for a deliberate choice", async () => {
  await using t = await fixture();
  for (const invalid of [
    [],
    [home, home],
    [{ ...home, model: "bad id" }],
    [{ ...home, remaining: -1 }],
    [{ ...home, remaining: 101 }],
    [{ ...home, remaining: "100" }],
    [{ ...home, remaining: 0 }],
    Array.from({ length: 65 }, () => home),
  ]) {
    t.reading(invalid);
    expect((await t.list()).frontier?.kind).toBe("choose");
  }
  t.reading([home], Date.now() - 301_000);
  expect((await t.list()).frontier?.kind).toBe("choose");
  t.reading([home], Date.now() + 60_000);
  expect((await t.list()).frontier?.kind).toBe("choose");
  t.reading([home], Date.now(), 2);
  expect((await t.list()).frontier?.kind).toBe("choose");
  writeFileSync(t.source, "not json");
  const failed = await t.list();
  expect(failed.profiles).toHaveLength(2);
  expect(failed.frontier?.kind).toBe("choose");
  expect(JSON.stringify(failed)).not.toContain(t.source);
  t.reading([home]);
  expect((await t.list()).frontier?.kind).toBe("auto");
});

// spec: DMN-2098, PRT-748
test("automatic first send rechecks the offer, model and allowance. It neither reroutes nor creates a thread on a mismatch", async () => {
  await using t = await fixture();
  const { c, workspaceId } = t;
  const first = await t.list();
  const start = {
    workspaceId,
    offer: first.profiles[1]?.offer ?? "",
    access: "full",
    model: home.model,
    selection: "auto",
  } as const;
  const send = () => c.call("harnesses.create", start);
  t.reading([work, { ...home, remaining: 0 }]);
  await expect(send()).rejects.toMatchObject({ failure: { error: { code: "conflict" } } });
  t.reading([home]);
  await expect(c.call("harnesses.create", { ...start, model: "fixture" })).rejects.toMatchObject({
    failure: { error: { code: "conflict" } },
  });
  t.preferences(["Work"]);
  await expect(send()).rejects.toMatchObject({ failure: { error: { code: "conflict" } } });
  t.preferences(["Work", "Home"]);
  t.reading([{ ...home, model: "unlisted" }]);
  await expect(c.call("harnesses.create", { ...start, model: "unlisted" })).rejects.toMatchObject({
    failure: { error: { code: "conflict" } },
  });
  await expect(c.call("harnesses.create", { ...start, selection: "pinned", model: "unlisted" })).rejects.toMatchObject({
    failure: { error: { code: "conflict" } },
  });
  await expect(
    c.call("harnesses.create", { workspaceId, offer: start.offer, access: "full", selection: "auto" }),
  ).rejects.toMatchObject({ failure: { error: { code: "bad_request" } } });
  expect((await c.call("threads.list", {})).threads).toEqual([]);
  t.reading([home]);
  const saved = await send();
  expect(saved.harness?.id).toBe("Home");
  t.reading([work]);
  expect(await c.call("thread.state", { threadId: saved.id })).toMatchObject({ model: { id: home.model } });
  const pinned = await c.call("harnesses.create", { ...start, selection: "pinned", model: "fixture" });
  expect(pinned.harness?.id).toBe("Home");
  const manual = await c.call("harnesses.create", {
    workspaceId,
    offer: start.offer,
    access: "full",
    model: "fixture",
  });
  expect(manual.harness?.id).toBe("Home");
});

test("CLI and native-agent thread spawning preserve frontier intelligence instead of falling back to Pi", async () => {
  await using t = await fixture();
  const { c, workspaceId } = t;
  // Note: fixture() starts with pi=false (`f.launch(false, ...)`), so launch a Pi-enabled daemon
  // with the same frontier config to exercise `threads.create` and `thread_create`.
  const f = configured();
  const init = join(f.paths.dir, "init.ts");
  const source = join(f.paths.dir, "reading.json");
  writeFileSync(
    init,
    `export default ctx => ctx.methods.define("harnesses.allowances", async () =>
    Bun.file(${JSON.stringify(source)}).json());`,
  );
  const writeConfig = (profiles: readonly unknown[], prefer: readonly string[]) =>
    writeFileSync(join(f.paths.dir, "harnesses.json"), JSON.stringify({ version: 1, node: "local", profiles, prefer }));
  const writeReading = (models: readonly unknown[], at = Date.now()) =>
    writeFileSync(source, JSON.stringify({ version: 1, at, models }));

  const claudeTools = { ...f.claude, tools: "omfp" };
  const codexTools = { ...f.codex, tools: "omfp" };
  writeConfig([claudeTools, codexTools], ["Work", "Home"]);
  writeReading([work, home]);
  const live = await f.launch(true, { userInit: init });
  const web = client(live.daemon, { name: "omfp/web" });
  const cli = client(live.daemon, { name: "omfp/cli" });
  try {
    const wsId = (await web.call("workspaces.list", {})).workspaces[0]?.id ?? "";
    const catalog = await web.call("harnesses.list", { workspaceId: wsId });
    const workOffer = catalog.profiles.find((p) => p.identity.id === "Work")?.offer ?? "";

    // 1. CLI and non-web callers (e.g. omfp/buddy, plugins) calling `threads.create` without explicit Pi model
    // pick the live frontier native harness & model instead of falling back to Pi.
    const cliThread = await cli.call("threads.create", { workspace: { id: wsId }, title: "CLI frontier" });
    expect(cliThread.harness?.id).toBe("Home");
    expect(await web.call("thread.state", { threadId: cliThread.id })).toMatchObject({ model: { id: home.model } });

    const buddy = client(live.daemon, { name: "omfp/buddy" });
    try {
      const buddyThread = await buddy.call("threads.create", { workspace: { id: wsId }, title: "Buddy frontier" });
      expect(buddyThread.harness?.id).toBe("Home");
      expect(await web.call("thread.state", { threadId: buddyThread.id })).toMatchObject({ model: { id: home.model } });
    } finally {
      buddy.close();
    }

    // 2. Native thread spawning via CLI (`spawningThreadId`) uses live frontier when available,
    // and keeps its own profile & stored model when allowances are stale (never falling back to Pi).
    const origin = await web.call("harnesses.create", {
      workspaceId: wsId,
      offer: workOffer,
      access: "full",
      model: "claude-opus-5-6",
    });
    const spawnedFrontier = await cli.call("threads.create", {
      workspace: { id: wsId },
      title: "Spawned frontier",
      spawningThreadId: origin.id,
    } as never);
    expect(spawnedFrontier.harness?.id).toBe("Home");
    expect(spawnedFrontier.provenance.createdBy).toEqual({ kind: "thread", threadId: origin.id });
    expect(await web.call("thread.state", { threadId: spawnedFrontier.id })).toMatchObject({
      model: { id: home.model },
    });

    // Stale reading -> keeps creator's own profile (Work) and stored model (claude-opus-5-6).
    writeReading([work, home], Date.now() - 301_000);
    const spawnedSame = await cli.call("threads.create", {
      workspace: { id: wsId },
      title: "Spawned same profile",
      spawningThreadId: origin.id,
    } as never);
    expect(spawnedSame.harness?.id).toBe("Work");
    expect(await web.call("thread.state", { threadId: spawnedSame.id })).toMatchObject({
      model: { id: "claude-opus-5-6" },
    });

    // 3. Supervised native thread never escalates to a full profile when spawning.
    const supervised = { ...claudeTools, id: "Sup", access: "supervised" };
    writeConfig([supervised, codexTools], ["Sup", "Home"]);
    writeReading([home]);
    const supCatalog = await web.call("harnesses.list", { workspaceId: wsId });
    const supOffer = supCatalog.profiles.find((p) => p.identity.id === "Sup")?.offer ?? "";
    const supOrigin = await web.call("harnesses.create", {
      workspaceId: wsId,
      offer: supOffer,
      access: "supervised",
    });
    const supSpawned = await cli.call("threads.create", {
      workspace: { id: wsId },
      title: "Supervised spawn",
      spawningThreadId: supOrigin.id,
    } as never);
    expect(supSpawned.harness?.id).toBe("Sup");
    expect(supSpawned.harness?.access).toBe("supervised");

    // If no compatible native profile remains (e.g. supervised archived), refuse instead of downgrading to Pi.
    writeConfig([codexTools], ["Home"]);
    await expect(
      cli.call("threads.create", {
        workspace: { id: wsId },
        title: "No downgrade",
        spawningThreadId: supOrigin.id,
      } as never),
    ).rejects.toMatchObject({ failure: { error: { code: "conflict" } } });

    // 4. Web UI explicitly choosing Pi (`client: "omfp/web"`, no spawningThreadId) still creates a Pi thread.
    const webPi = await web.call("threads.create", { workspace: { id: wsId }, title: "Explicit web Pi" });
    expect(webPi.harness).toBeUndefined();
    expect(workspaceId).toBeTruthy();
    expect(c).toBeTruthy();
  } finally {
    web.close();
    cli.close();
    await live.stop();
    removeDir(live);
  }
});
