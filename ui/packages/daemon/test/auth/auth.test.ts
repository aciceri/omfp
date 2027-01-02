// The daemon's credentials and logins (`features/auth.ts`): omfp's own `auth.json` and pi-ai OAuth flows shown by a
// window. A fake OAuth provider runs the flow; nothing touches the network.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { envApiKeyAuth, fauxProvider, type OAuthAuth, type Provider } from "@earendil-works/pi-ai";
import type { ServerFrame } from "@omfp/protocol";
import { createModelRuntime, extraProviders } from "../../src/pi/models.ts";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon } from "../kernel/support.ts";

const PROVIDER = "fake-oauth";

const notice = {
  message: "Review these terms before signing in.",
  links: [{ label: "Service terms", url: "https://fake.test/terms" }],
};

/** What the fake flow did, with optional notice and simulated browser callback. */
let flow: {
  code?: string;
  method?: string;
  choose?: boolean;
  showNotice?: boolean;
  browser?: { callback: AbortController; exchanged: Promise<void> };
} = {};

const oauth: OAuthAuth = {
  name: "Fake (OAuth)",
  async login(interaction) {
    if (flow.choose) {
      const options = [
        { id: "browser", label: "Browser" },
        { id: "device-code", label: "Device code" },
      ];
      flow.method = await interaction.prompt({ type: "select", message: "Sign in with", options, default: "browser" });
    }
    if (flow.showNotice) interaction.notify({ type: "info", ...notice });
    interaction.notify({ type: "auth_url", url: "https://fake.test/authorize", instructions: "Sign in" });
    interaction.notify({ type: "progress", message: "Waiting for the code" });
    const browser = flow.browser;
    if (browser === undefined) {
      flow.code = await interaction.prompt({ type: "manual_code", message: "Paste the code", placeholder: "code" });
    } else {
      const callback = browser.callback.signal;
      const manual = interaction.prompt({ type: "manual_code", message: "Paste the code", signal: callback });
      await Promise.race([
        manual,
        new Promise<void>((resolve) => callback.addEventListener("abort", () => resolve(), { once: true })),
      ]);
      await browser.exchanged;
      interaction.signal?.throwIfAborted();
      flow.code = "browser";
    }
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
/** A provider without OAuth: pi asks for its API key. */
const KEYED = "fake-keyed";
const keyedFaux = fauxProvider({ provider: KEYED, models: [{ id: "keyed-1", name: "Keyed 1" }] });
const keyed: Provider = Object.assign(Object.create(keyedFaux.provider) as Provider, {
  name: "Keyed",
  auth: { apiKey: envApiKeyAuth("Keyed API key", ["OMFP_TEST_KEYED_API_KEY"]) },
});
/** A provider whose key pi cannot ask for (only an environment variable gives it). */
const UNASKED = "fake-unasked";
const unaskedFaux = fauxProvider({ provider: UNASKED, models: [{ id: "unasked-1", name: "Unasked 1" }] });
const unasked: Provider = Object.assign(Object.create(unaskedFaux.provider) as Provider, {
  auth: { apiKey: { name: "Unasked API key", resolve: async () => undefined } },
});
/** The faux provider, with OAuth as its only auth: its model is usable only after a login. */
const fake: Provider = Object.assign(Object.create(faux.provider) as Provider, { auth: { oauth } });

let daemon: TestDaemon;
let socket: RawSocket;
const savedHome = process.env.HOME;

beforeEach(async () => {
  flow = {};
  for (const provider of [fake, keyed, unasked]) extraProviders.add(provider);
  daemon = await testDaemon();
  process.env.HOME = join(daemon.dir, "home");
  socket = await RawSocket.ready(daemon.daemon, { secretInput: true });
  resultOf(await socket.request("subscribe", { topic: "index" }));
  // The login's window: a connection that reported its state, as the app's windows do (DMN-1360).
  resultOf(await socket.request("widgets.report", { widgets: [] }));
});

afterEach(async () => {
  socket.close();
  await daemon.stop();
  removeDir(daemon);
  for (const provider of [fake, keyed, unasked]) extraProviders.delete(provider);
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

// spec: DMN-940, PRT-637, PRT-140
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

// spec: PRT-637
test("Pi's Google AI Ultra subscription provider is offered before sign-in", async () => {
  const runtime = await createModelRuntime(join(daemon.dataDir, "pi-agent"));
  const provider = runtime.getProvider("google-ai-ultra");
  expect(provider?.auth.oauth?.isSubscription).toBe(true);
  expect(runtime.getModels().some((model) => model.provider === "google-ai-ultra")).toBe(true);
  const { providers } = resultOf(await socket.request("auth.providers", {})) as {
    providers: { id: string; authenticated: boolean }[];
  };
  expect(providers).toContainEqual(expect.objectContaining({ id: "google-ai-ultra", authenticated: false }));
});

// spec: DMN-1716, DMN-221, DMN-223, DMN-290, DMN-236, PRT-130, PRT-131, PRT-133, DMN-940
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

  expect(resultOf(await socket.request("auth.logout", { providerId: PROVIDER }))).toEqual({
    providerId: PROVIDER,
    removed: 1,
    remainingSource: null,
  });
  expect(JSON.parse(readFileSync(authFile(), "utf8"))).not.toHaveProperty(PROVIDER);
});

// spec: PRT-637
test("the providers list OAuth logins first, then the ones that take an API key, with the key's name", async () => {
  const { providers } = resultOf(await socket.request("auth.providers", {})) as {
    providers: { id: string; name: string; keyName?: string; available: boolean; authenticated: boolean }[];
  };
  expect(providers).toContainEqual({
    id: KEYED,
    name: "Keyed",
    keyName: "Keyed API key",
    available: true,
    authenticated: false,
  });
  expect(providers).toContainEqual(
    expect.objectContaining({ id: "google", name: "Google", keyName: "Gemini API key", available: true }),
  );
  expect(providers.map(({ id }) => id)).not.toContain(UNASKED);
  const firstKeyed = providers.findIndex(({ keyName }) => keyName !== undefined);
  expect(providers.slice(firstKeyed).every(({ keyName }) => keyName !== undefined)).toBe(true);
  expect(providers.slice(0, firstKeyed).map(({ id }) => id)).toEqual(expect.arrayContaining([PROVIDER, "anthropic"]));
});

// spec: PRT-637
test("a stored key pi cannot read does not hide the other providers", async () => {
  mkdirSync(dirname(authFile()), { recursive: true });
  writeFileSync(authFile(), JSON.stringify({ google: { type: "api_key", key: 5 } }));
  const { providers } = resultOf(await socket.request("auth.providers", {})) as { providers: { id: string }[] };
  expect(providers.find(({ id }) => id === "google")).toMatchObject({ authenticated: false });
  expect(providers.map(({ id }) => id)).toEqual(expect.arrayContaining([PROVIDER, KEYED]));
});

// spec: DMN-1716, PRT-638, PRT-641
test("a login without OAuth asks the window for the API key and keeps it in omfp's auth.json alone", async () => {
  const login = socket.request("auth.login", { providerId: KEYED });
  const input = await socket.next(
    "the key's input",
    (frame) => frame.type === "window_request" && frame.request.kind === "login_input",
  );
  expect(input).toMatchObject({
    request: {
      kind: "login_input",
      providerId: KEYED,
      name: "Keyed",
      message: "Enter Keyed API key",
      placeholder: null,
      secret: true,
    },
  });
  const requestId = input.type === "window_request" ? input.id : "";
  const key = "key-for-this-test";
  resultOf(await socket.request("windows.answer", { requestId, answer: { kind: "login_input", value: key } }));
  expect(resultOf(await login)).toEqual({ providerId: KEYED, name: "Keyed" });
  expect(JSON.parse(readFileSync(authFile(), "utf8"))).toMatchObject({ [KEYED]: { type: "api_key", key } });
  expect(resultOf(await socket.request("auth.models", {}))).toEqual({
    models: expect.arrayContaining([{ id: "keyed-1", name: "Keyed 1", provider: KEYED }]),
  });
  const keyedLogin = { providerId: KEYED, name: "Keyed", url: null, instructions: null, progress: null, asksKey: true };
  expect(indexEvents("login_changed")).toEqual([
    { kind: "login_changed", login: keyedLogin },
    { kind: "login_changed", login: null },
  ]);
  expect(JSON.stringify(socket.frames)).not.toContain(key);

  const refused = await socket.request("auth.login", { providerId: UNASKED });
  expect(refused).toMatchObject({ ok: false, error: { code: "bad_request" } });
  expect(JSON.stringify(refused)).toContain(KEYED);
});

/** Logs in to `providerId`, answering each question with `answer`'s value; its questions and its response. */
async function answering(providerId: string, answer: (request: Record<string, unknown>) => unknown) {
  const start = socket.frames.length;
  const login = socket.request("auth.login", { providerId });
  const requests: Record<string, unknown>[] = [];
  for (let seen = start; ; ) {
    const frame = await socket.next("a question or the login's end", (next) => {
      if (socket.frames.indexOf(next) < seen) return false;
      if (next.type === "window_request") return next.request.kind === "login_input";
      return next.type === "event" && next.event.kind === "login_changed" && next.event.login === null;
    });
    if (frame.type !== "window_request") return { requests, response: await login };
    seen = socket.frames.indexOf(frame) + 1;
    const request = frame.request as unknown as Record<string, unknown>;
    requests.push(request);
    const value = answer(request);
    resultOf(await socket.request("windows.answer", { requestId: frame.id, answer: { kind: "login_input", value } }));
  }
}

// spec: PRT-640
test("only a question that takes a blank says so and takes an empty answer", async () => {
  const bedrock = await answering("amazon-bedrock", ({ message }) =>
    String(message).startsWith("Select") ? "credential-chain" : "",
  );
  expect(bedrock.requests.map(({ optional, secret }) => [optional, secret])).toEqual([
    [undefined, undefined],
    [true, undefined],
  ]);
  expect(resultOf(bedrock.response)).toEqual({ providerId: "amazon-bedrock", name: "Amazon Bedrock" });

  // An account id is needed: without it the login fails and stores nothing.
  const cloudflare = await answering("cloudflare-workers-ai", ({ secret }) => (secret === true ? "a-key" : ""));
  expect(cloudflare.requests.map(({ optional, secret }) => [optional, secret])).toEqual([
    [undefined, true],
    [undefined, undefined],
  ]);
  expect(cloudflare.response).toMatchObject({ ok: false, error: { code: "omp_error" } });
  expect(JSON.parse(readFileSync(authFile(), "utf8"))).not.toHaveProperty("cloudflare-workers-ai");
});

// spec: DMN-1724
test("a typed key reaches the provider as typed, and a missing one leaves the stored credential", async () => {
  const ran = join(daemon.dir, "ran");
  const used = async () =>
    (await (await createModelRuntime(join(daemon.dataDir, "pi-agent"))).getAuth(KEYED))?.auth.apiKey;
  for (const key of [`!touch ${ran}`, "a$HOME-$$-${HOME}!b", "$!x", "!$"]) {
    expect(resultOf((await answering(KEYED, () => key)).response)).toEqual({ providerId: KEYED, name: "Keyed" });
    expect(await used()).toBe(key);
  }
  expect(existsSync(ran)).toBe(false);
  for (const bad of ["  ", 5, { key: "x" }]) {
    expect((await answering(KEYED, () => bad)).response.ok).toBe(false);
    expect(await used()).toBe("!$");
  }
});

// spec: PRT-642
test("a window that would show the key is not asked for it, but still logs in with OAuth", async () => {
  const old = await RawSocket.ready(daemon.daemon);
  try {
    resultOf(await old.request("widgets.report", { widgets: [] }));
    const refused = await old.request("auth.login", { providerId: KEYED });
    expect(refused).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(JSON.stringify(refused)).toContain("reload it");
    const login = old.request("auth.login", { providerId: PROVIDER });
    await old.next("the code's input", ({ type }) => type === "window_request");
    resultOf(await old.request("auth.login_cancel", {}));
    expect((await login).ok).toBe(false);
    expect(JSON.stringify(old.frames.filter(({ type }) => type === "window_request"))).not.toContain(KEYED);
  } finally {
    old.close();
  }
});

// spec: DMN-1711
test("a login's choice with a default takes it without asking the window", async () => {
  flow.choose = true;
  const login = socket.request("auth.login", { providerId: PROVIDER });
  const input = await socket.next(
    "the login input",
    (frame) => frame.type === "window_request" && frame.request.kind === "login_input",
  );
  expect(input).toMatchObject({ request: { message: "Paste the code" } });
  const requestId = input.type === "window_request" ? input.id : "";
  resultOf(await socket.request("windows.answer", { requestId, answer: { kind: "login_input", value: "7" } }));
  resultOf(await login);
  expect(flow.method).toBe("browser");
});

// spec: PRT-629
test("an SDK sign-in notice and its links stay on the index independently of progress", async () => {
  flow.showNotice = true;
  const login = socket.request("auth.login", { providerId: PROVIDER });
  const input = await socket.next(
    "the login input",
    (frame) => frame.type === "window_request" && frame.request.kind === "login_input",
  );
  expect(indexEvents("login_changed")).toContainEqual({
    kind: "login_changed",
    login: { providerId: PROVIDER, name: "Fake (OAuth)", url: null, instructions: null, progress: null, notice },
  });
  expect(indexEvents("login_changed").at(-1)).toMatchObject({
    login: { progress: "Waiting for the code", notice },
  });
  const requestId = input.type === "window_request" ? input.id : "";
  resultOf(await socket.request("windows.answer", { requestId, answer: { kind: "login_input", value: null } }));
  expect(await login).toMatchObject({ ok: false, error: { code: "conflict" } });
  expect(indexEvents("login_changed").at(-1)).toEqual({ kind: "login_changed", login: null });
});

// spec: PRT-627
test("a browser callback retires only its unanswered paste request before credential exchange finishes", async () => {
  const callback = new AbortController();
  const exchange = Promise.withResolvers<void>();
  flow.browser = { callback, exchanged: exchange.promise };
  const login = socket.request("auth.login", { providerId: PROVIDER });
  try {
    const input = await socket.next(
      "the manual input",
      (frame) => frame.type === "window_request" && frame.request.kind === "login_input",
    );
    const requestId = input.type === "window_request" ? input.id : "";
    callback.abort();
    for (const value of ["stale", null]) {
      expect(
        await socket.request("windows.answer", { requestId, answer: { kind: "login_input", value } }),
      ).toMatchObject({ ok: false, error: { code: "not_found" } });
    }
    const closed = await socket.next(
      "the notice closing the prompt",
      (frame) => frame.type === "window_request" && frame.request.kind === "login_input_closed",
    );
    expect(closed).toMatchObject({ request: { kind: "login_input_closed", requestId } });
    expect(indexEvents("login_changed").at(-1)).toMatchObject({ login: { providerId: PROVIDER } });
  } finally {
    exchange.resolve();
    expect(resultOf(await login)).toEqual({ providerId: PROVIDER, name: "Fake (OAuth)" });
  }
  expect(JSON.parse(readFileSync(authFile(), "utf8"))).toMatchObject({ [PROVIDER]: { access: "access-browser" } });
});

// spec: DMN-222, PRT-132
test("cancelling a login, or a null answer, fails it with conflict and clears the index", async () => {
  const login = socket.request("auth.login", { providerId: PROVIDER });
  const isInput = (frame: ServerFrame) => frame.type === "window_request" && frame.request.kind === "login_input";
  const pending = await socket.next("the login input", isInput);
  expect(resultOf(await socket.request("auth.login_cancel", {}))).toEqual({ providerId: PROVIDER });
  const pendingId = pending.type === "window_request" ? pending.id : "";
  expect(
    await socket.request("windows.answer", { requestId: pendingId, answer: { kind: "login_input", value: "late" } }),
  ).toMatchObject({ ok: false, error: { code: "not_found" } });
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
