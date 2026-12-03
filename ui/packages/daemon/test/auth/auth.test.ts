// The daemon's credentials and logins (`features/auth.ts`): omfp's own `auth.json`, pi-ai OAuth flows shown by a
// window, and pi's logins copied from a fake home. A fake OAuth provider runs the flow; nothing touches the network.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxProvider, type OAuthAuth, type Provider } from "@earendil-works/pi-ai";
import type { ServerFrame } from "@omfp/protocol";
import { extraProviders } from "../../src/pi/models.ts";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon } from "../kernel/support.ts";

const PROVIDER = "fake-oauth";

/** What the fake flow did; `code` is what the window pasted. */
let flow: { code?: string } = {};

const oauth: OAuthAuth = {
  name: "Fake (OAuth)",
  async login(interaction) {
    interaction.notify({ type: "auth_url", url: "https://fake.test/authorize", instructions: "Sign in" });
    interaction.notify({ type: "progress", message: "Waiting for the code" });
    flow.code = await interaction.prompt({ type: "manual_code", message: "Paste the code", placeholder: "code" });
    return { type: "oauth", access: `access-${flow.code}`, refresh: "refresh", expires: Date.now() + 3_600_000 };
  },
  async refresh(credential) {
    return credential;
  },
  async toAuth(credential) {
    return { apiKey: credential.access };
  },
};

const faux = fauxProvider({ provider: PROVIDER, models: [{ id: "fake-1", name: "Fake 1" }] });
/** The faux provider, with OAuth as its only auth: its model is usable only after a login. */
const fake: Provider = Object.assign(Object.create(faux.provider) as Provider, { auth: { oauth } });

let daemon: TestDaemon;
let socket: RawSocket;
const savedHome = process.env.HOME;

beforeEach(async () => {
  flow = {};
  extraProviders.add(fake);
  daemon = await testDaemon();
  process.env.HOME = join(daemon.dir, "home");
  socket = await RawSocket.ready(daemon.daemon);
  resultOf(await socket.request("subscribe", { topic: "index" }));
});

afterEach(async () => {
  socket.close();
  await daemon.stop();
  removeDir(daemon);
  extraProviders.delete(fake);
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
});

const authFile = () => join(daemon.dataDir, "pi-agent", "auth.json");

/** The `index` events received so far of `kind`. */
function indexEvents(kind: string): unknown[] {
  return socket.frames.flatMap((frame) =>
    frame.type === "event" && frame.topic === "index" && (frame.event as { kind: string }).kind === kind
      ? [frame.event]
      : [],
  );
}

// spec: DMN-940, PRT-129, PRT-140
test("a fresh data dir has no credentials: providers list logins, no model is usable", async () => {
  const { providers } = resultOf(await socket.request("auth.providers", {})) as {
    providers: { id: string; name: string; available: boolean; authenticated: boolean }[];
  };
  expect(providers).toContainEqual({ id: PROVIDER, name: "Fake (OAuth)", available: true, authenticated: false });
  expect(providers.map(({ id }) => id)).toContain("anthropic");
  const status = resultOf(await socket.request("auth.status", {})) as { models: number; keysFile: string };
  expect(status.keysFile).toBe(authFile());
  expect(resultOf(await socket.request("auth.models", {}))).toEqual({
    models: expect.not.arrayContaining([expect.objectContaining({ provider: PROVIDER })]),
  });
  expect(existsSync(join(process.env.HOME ?? "", ".pi"))).toBe(false);
});

// spec: DMN-220, DMN-221, DMN-290, DMN-236, PRT-130, PRT-131, DMN-940
test("a login runs its flow in the calling window and stores the credential in omfp's auth.json", async () => {
  const before = (resultOf(await socket.request("auth.status", {})) as { models: number }).models;
  const login = socket.request("auth.login", { providerId: PROVIDER });
  const isInput = (frame: ServerFrame) => frame.type === "window_request" && frame.request.kind === "login_input";
  const input = await socket.next("the login input", isInput);
  const notices = socket.frames.flatMap((frame) => (frame.type === "window_request" ? [frame.request] : []));
  expect(notices).toEqual([
    {
      kind: "login_url",
      providerId: PROVIDER,
      name: "Fake (OAuth)",
      url: "https://fake.test/authorize",
      launchUrl: null,
      instructions: "Sign in",
    },
    { kind: "login_progress", providerId: PROVIDER, name: "Fake (OAuth)", message: "Waiting for the code" },
    { kind: "login_input", providerId: PROVIDER, name: "Fake (OAuth)", message: "Paste the code", placeholder: "code" },
  ]);
  const requestId = input.type === "window_request" ? input.id : "";
  resultOf(await socket.request("windows.answer", { requestId, answer: { kind: "login_input", value: "42" } }));
  expect(resultOf(await login)).toEqual({ providerId: PROVIDER, name: "Fake (OAuth)" });
  expect(flow.code).toBe("42");

  const stored = JSON.parse(readFileSync(authFile(), "utf8")) as Record<string, { type: string; access: string }>;
  expect(stored[PROVIDER]).toMatchObject({ type: "oauth", access: "access-42" });
  expect(indexEvents("login_changed").at(0)).toEqual({
    kind: "login_changed",
    login: { providerId: PROVIDER, name: "Fake (OAuth)", url: null, instructions: null, progress: null },
  });
  expect(indexEvents("login_changed")).toContainEqual({
    kind: "login_changed",
    login: {
      providerId: PROVIDER,
      name: "Fake (OAuth)",
      url: "https://fake.test/authorize",
      instructions: "Sign in",
      progress: "Waiting for the code",
    },
  });
  expect(indexEvents("login_changed").at(-1)).toEqual({ kind: "login_changed", login: null });
  await socket.next("the new count", (frame) => {
    return (
      frame.type === "event" &&
      frame.topic === "index" &&
      (frame.event as { kind: string; models?: number }).models === before + 1
    );
  });
  expect(resultOf(await socket.request("auth.models", {}))).toEqual({
    models: expect.arrayContaining([{ id: "fake-1", name: "Fake 1", provider: PROVIDER }]),
  });

  // spec: DMN-223, PRT-133
  expect(resultOf(await socket.request("auth.logout", { providerId: PROVIDER }))).toEqual({
    providerId: PROVIDER,
    removed: 1,
    remainingSource: null,
  });
  expect(JSON.parse(readFileSync(authFile(), "utf8"))).not.toHaveProperty(PROVIDER);
});

// spec: DMN-222, PRT-132
test("cancelling a login, or a null answer, fails it with conflict and clears the index", async () => {
  const login = socket.request("auth.login", { providerId: PROVIDER });
  const isInput = (frame: ServerFrame) => frame.type === "window_request" && frame.request.kind === "login_input";
  await socket.next("the login input", isInput);
  expect(resultOf(await socket.request("auth.login_cancel", {}))).toEqual({ providerId: PROVIDER });
  expect(await login).toMatchObject({
    ok: false,
    error: { code: "conflict", message: "the login to Fake (OAuth) was cancelled" },
  });
  expect(resultOf(await socket.request("auth.login_cancel", {}))).toEqual({ providerId: null });

  socket.frames.length = 0;
  const again = socket.request("auth.login", { providerId: PROVIDER });
  const input = await socket.next("the login input", isInput);
  const requestId = input.type === "window_request" ? input.id : "";
  resultOf(await socket.request("windows.answer", { requestId, answer: { kind: "login_input", value: null } }));
  expect(await again).toMatchObject({ ok: false, error: { code: "conflict" } });
  expect(indexEvents("login_changed").at(-1)).toEqual({ kind: "login_changed", login: null });
  expect(await socket.request("auth.login", { providerId: "nope" })).toMatchObject({
    ok: false,
    error: { code: "bad_request" },
  });
});

// spec: DMN-941, DMN-942, PRT-136, PRT-137
test("pi's logins in the fake home are listed without secrets and copied into omfp's auth.json", async () => {
  expect(resultOf(await socket.request("auth.importable", {}))).toEqual({ providers: [] });
  const piDir = join(process.env.HOME ?? "", ".pi", "agent");
  mkdirSync(piDir, { recursive: true });
  const piLogins = {
    [PROVIDER]: { type: "oauth", access: "pi-access", refresh: "pi-refresh", expires: Date.now() + 3_600_000 },
    openai: { type: "api_key", key: "sk-pi" },
  };
  writeFileSync(join(piDir, "auth.json"), JSON.stringify(piLogins));
  const before = readFileSync(join(piDir, "auth.json"), "utf8");
  const importable = resultOf(await socket.request("auth.importable", {}));
  expect(importable).toEqual({
    providers: [
      { providerId: PROVIDER, oauth: true },
      { providerId: "openai", oauth: false },
    ],
  });
  expect(JSON.stringify(importable)).not.toContain("pi-access");
  expect(resultOf(await socket.request("auth.import", {}))).toEqual(importable);
  expect(resultOf(await socket.request("auth.import", {}))).toEqual(importable);
  expect(JSON.parse(readFileSync(authFile(), "utf8"))).toEqual(piLogins);
  expect(readFileSync(join(piDir, "auth.json"), "utf8")).toBe(before);
  expect(existsSync(join(piDir, "auth.json.lock"))).toBe(false);
  const { providers } = resultOf(await socket.request("auth.providers", {})) as {
    providers: { id: string; authenticated: boolean }[];
  };
  expect(providers.find(({ id }) => id === PROVIDER)?.authenticated).toBe(true);

  writeFileSync(join(piDir, "auth.json"), "{ not json");
  expect(await socket.request("auth.importable", {})).toMatchObject({ ok: false, error: { code: "omp_error" } });
});
