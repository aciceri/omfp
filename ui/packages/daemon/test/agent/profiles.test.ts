// Profile selection is local to the daemon and to an exact workspace (DMN-1733).
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBinding } from "../../src/agent/binding.ts";
import { profileEnvironment } from "../../src/native/account.ts";
import { installations } from "../../src/native/installations.ts";
import { boundProfile, loadProfiles, machine, resolveProfile } from "../../src/native/profiles.ts";

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-profiles-")));
  const project = join(root, "project");
  const home = join(root, "home");
  const work = join(root, "work");
  for (const path of [project, home, work]) mkdirSync(path);
  const a = {
    id: "Work",
    account: "business",
    kind: "claude",
    sdk: "/local/sdk.mjs",
    command: ["/local/claude"],
    home: work,
    login: "a@example.invalid",
    workspaces: [project],
    access: "supervised",
    tools: "native",
    slots: 1,
  };
  const b = {
    ...a,
    id: "Home",
    account: "personal",
    home,
    login: "b@example.invalid",
    access: "full",
    tools: "omfp",
    slots: 2,
  };
  return {
    root,
    project,
    a,
    b,
    write(profiles: unknown[], version = 1, rest: object = {}) {
      writeFileSync(join(root, "harnesses.json"), JSON.stringify({ version, node: "alpha", profiles, ...rest }));
    },
    [Symbol.dispose]() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

// spec: DMN-1733
test("only eligible accounts appear, and the window gets neither launch data nor login", () => {
  using f = fixture();
  expect(loadProfiles(f.root, f.project)).toEqual([]);
  f.write([f.a, f.b]);
  expect(loadProfiles(f.root, f.a.home)).toEqual([]);
  const [work, personal] = loadProfiles(f.root, f.project);
  expect(work?.binding.identity).toEqual({
    id: "Work",
    kind: "claude",
    account: "business",
    node: "alpha",
    access: "supervised",
    tools: "native",
    checksLogin: true,
  });
  if (!work || !personal) throw new Error("Both approved profiles must be selectable");
  expect(personal.binding.identity.account).toBe("personal");
  expect(JSON.stringify(work.binding)).not.toContain(f.root);
  expect(JSON.stringify(work.binding)).not.toContain(f.a.login);
  expect(Object.isFrozen(work.binding.identity)).toBe(true);
  expect(Object.isFrozen(work.command)).toBe(true);
  const restored = readBinding(JSON.stringify(work.binding));
  expect(Object.isFrozen(restored)).toBe(true);
  expect(Object.isFrozen(restored.identity)).toBe(true);
  expect(resolveProfile(f.root, f.project, restored)).toEqual(work);
  expect(() => readBinding(JSON.stringify({ ...restored, version: 2 }))).toThrow(/version/);
  expect(() =>
    readBinding(JSON.stringify({ ...restored, identity: { ...restored.identity, login: "untrusted" } })),
  ).toThrow(/binding/);
  expect(() => readBinding(" ".repeat(2049))).toThrow(/2048/);
  expect(() => readBinding('{"kind":"pi"}')).toThrow(/binding/);
});

// spec: DMN-1733
test("ambiguous grants, shared account homes, unsafe commands and unknown configuration fail closed", () => {
  using f = fixture();
  for (const profiles of [
    [f.a, f.a],
    [f.a, { ...f.b, home: f.a.home }],
    [{ ...f.a, command: ["relative"] }],
    [{ ...f.a, command: ["/x", "ignored"] }],
    [{ ...f.a, access: "yolo" }],
    [{ ...f.a, slots: 0 }],
    [{ ...f.a, root: "*" }],
    [{ ...f.a, workspaces: [] }],
    [{ ...f.a, sdk: undefined }],
    [{ ...f.a, kind: "codex" }],
    [{ ...f.a, kind: "not-installed" }],
  ]) {
    f.write(profiles);
    expect(() => loadProfiles(f.root, f.project)).toThrow(/harnesses.json/);
  }
  f.write([f.a], 2);
  expect(() => loadProfiles(f.root, f.project)).toThrow(/harnesses.json/);
});

// spec: DMN-1733
test("a saved thread cannot follow a renamed account, an edited grant or a removed folder", () => {
  using f = fixture();
  f.write([f.a, f.b]);
  const original = loadProfiles(f.root, f.project)[0];
  if (!original) throw new Error("Work should be eligible");
  for (const edit of [
    { login: f.b.login },
    { account: "other" },
    { access: "full" },
    { tools: "omfp" },
    { home: f.b.home },
    { command: ["/another"] },
    { workspaces: [f.a.home] },
  ]) {
    f.write([{ ...f.a, ...edit }]);
    expect(() => resolveProfile(f.root, f.project, original.binding)).toThrow(/original/);
  }
  f.write([{ ...f.a, slots: 3 }]);
  expect(resolveProfile(f.root, f.project, original.binding).slots).toBe(3);
});

// spec: DMN-1750
test("different aliases and project grants for the same account share the smallest configured allowance", () => {
  using f = fixture();
  f.write([{ ...f.a, slots: 3 }, { ...f.a, id: "narrow", workspaces: [f.a.home], slots: 1 }, f.b]);
  expect(loadProfiles(f.root, f.project).map((p) => p.slots)).toEqual([1, 2]);
  expect(loadProfiles(f.root, f.a.home).map((p) => p.slots)).toEqual([1]);
});

// spec: DMN-1766
test("aliases cannot hide different identities or share an SDK store across account labels", () => {
  using f = fixture();
  const checked = { ...f.a, organization: "Studio" };
  for (const profiles of [
    [{ ...checked, login: undefined }],
    [checked, { ...checked, id: "Alias", organization: "Other" }],
    [checked, { ...checked, id: "Alias", login: f.b.login }],
  ]) {
    f.write(profiles);
    expect(() => loadProfiles(f.root, f.project)).toThrow(/harnesses.json/);
  }
  f.write([f.a, f.b]);
  const original = loadProfiles(f.root, f.project)[0];
  if (!original) throw new Error("Missing test account");
  mkdirSync(join(f.b.home, ".claude"));
  symlinkSync(join(f.b.home, ".claude"), join(f.a.home, ".claude"));
  expect(() => loadProfiles(f.root, f.project)).toThrow(/harnesses.json/);
  f.write([f.a]);
  expect(() => resolveProfile(f.root, f.project, original.binding)).toThrow(/original/);
});

// spec: DMN-1816, DMN-1817
test("the local tool default never expands the remote seat or a pinned native assignment", () => {
  using f = fixture();
  const checkedWorker = { id: "Remote", login: f.a.login };
  const local = { ...f.a, access: "full", login: undefined, checkedWorker };
  f.write([local]);
  const [before, worker] = loadProfiles(f.root, f.project);
  if (!before || !worker) throw new Error("Missing original grants.");
  for (const tools of [undefined, "omfp"]) {
    f.write([{ ...local, tools }]);
    const [regular, unchanged] = loadProfiles(f.root, f.project);
    expect(regular?.binding.identity.tools).toBe("omfp");
    expect(unchanged).toEqual(worker);
    expect(() => resolveProfile(f.root, f.project, before.binding)).toThrow(/original/);
    f.write([{ ...local, tools, includeNativeChats: true }]);
    const profiles = loadProfiles(f.root, f.project);
    expect(profiles).toHaveLength(2);
    expect(profiles[1]).toEqual(worker);
    expect(boundProfile(profiles, before.binding.revision, before.binding.identity)?.binding).toEqual(before.binding);
    expect(boundProfile(profiles, worker.binding.revision, before.binding.identity)).toBeUndefined();
    expect(
      boundProfile(profiles, before.binding.revision, { ...before.binding.identity, access: "supervised" }),
    ).toBeUndefined();
    expect(profiles[0]?.binding).toEqual(regular?.binding);
  }
  for (const invalid of [
    { ...local, includeNativeChats: true },
    { ...local, tools: "omfp", includeNativeChats: 1 },
  ]) {
    f.write([invalid]);
    expect(() => loadProfiles(f.root, f.project)).toThrow(/harnesses.json/);
  }
});

// spec: DMN-1816
test("a checked worker keeps the original local grants and the same slot and login store", () => {
  using f = fixture();
  const local = { ...f.a, login: undefined };
  const full = { ...local, id: "Full", access: "full", slots: 3 };
  f.write([local, full]);
  const prior = loadProfiles(f.root, f.project);
  const checkedWorker = { id: "Remote", login: f.a.login, organization: "Studio" };
  f.write([local, { ...full, checkedWorker }]);
  const now = loadProfiles(f.root, f.project);
  expect(Object.freeze(now.slice(0, 2))).toEqual(prior);
  expect(now).toHaveLength(3);
  const worker = now[2];
  if (!worker) throw new Error("Missing the checked profile");
  expect(worker).toMatchObject({
    login: f.a.login,
    organization: "Studio",
    home: full.home,
    slots: 1,
    binding: { identity: { id: "Remote", checksLogin: true, access: "full", tools: "native", account: full.account } },
  });
  expect(JSON.stringify(worker.binding)).not.toContain(f.a.login);
  expect(loadProfiles(f.root, f.a.home)).toEqual([]);
  f.write([local, { ...full, checkedWorker: { ...checkedWorker, login: f.b.login } }]);
  expect(() => resolveProfile(f.root, f.project, worker.binding)).toThrow(/original/);
  f.write([local, full]);
  expect(() => resolveProfile(f.root, f.project, worker.binding)).toThrow(/original/);
  expect(loadProfiles(f.root, f.project)).toEqual(prior);
});

// spec: DMN-1816
test("a checked worker cannot widen access, invent a store, change accounts or exceed the catalog", () => {
  using f = fixture();
  const checkedWorker = { id: "Remote", login: f.a.login };
  const entry = { ...f.a, login: undefined, access: "full", checkedWorker };
  f.write([{ ...entry, access: "supervised" }]);
  expect(() => loadProfiles(f.root, f.project)).toThrow(/checkedWorker.*Full YOLO.*No profile was selected/);
  f.write([{ ...entry, id: "Remote" }]);
  expect(() => loadProfiles(f.root, f.project)).toThrow(/distinct ID/);
  f.write([entry, { ...entry, checkedWorker: undefined, id: "Second", home: f.b.home }]);
  expect(() => loadProfiles(f.root, f.project)).toThrow(/same sign-in directory/);
  const local = { ...entry, id: "Local", checkedWorker: undefined };
  for (const profiles of [
    [{ ...entry, access: "supervised" }],
    [{ ...entry, tools: "other" }],
    [{ ...entry, login: f.b.login }],
    [{ ...entry, kind: "antigravity", sdk: undefined }],
    [{ ...entry, checkedWorker: { id: "Remote" } }],
    [{ ...entry, checkedWorker: { ...checkedWorker, account: "another" } }],
    [entry, { ...local, id: "Remote" }],
    [local, { ...entry, checkedWorker: { ...checkedWorker, id: "Local" } }],
    [entry, { ...local, checkedWorker: { id: "Other", login: f.b.login } }],
    [entry, { ...local, home: f.b.home, workspaces: [f.b.home] }],
    [entry, ...Array.from({ length: 63 }, (_, i) => ({ ...local, id: "Local" + i }))],
  ]) {
    f.write(profiles);
    expect(() => loadProfiles(f.root, f.project)).toThrow(/harnesses.json/);
  }
});

// spec: DMN-1730, DMN-1733, DMN-1766, DMN-1807
test("Claude can keep its login home for Keychain while selecting one private account directory", () => {
  using f = fixture();
  const home = f.b.home;
  const work = join(f.root, "Claude Work");
  const personal = join(home, ".claude");
  for (const dir of [work, personal]) mkdirSync(dir, { mode: 0o700 });
  const office = { ...f.a, home, claudeConfigDir: work };
  f.write([office, f.b]);
  const [a, b] = loadProfiles(f.root, f.project);
  if (!a || !b) throw new Error("Both Claude profiles should be selectable with separate sign-ins.");
  for (const [profile, store] of [
    [a, work],
    [b, personal],
  ] as const) {
    const env = profileEnvironment("claude", profile, {
      HOME: "/wrong",
      CLAUDE_CONFIG_DIR: "/other",
      ANTHROPIC_API_KEY: "omit",
    });
    expect(env).toEqual({ HOME: home, CLAUDE_CONFIG_DIR: store });
    expect(Object.isFrozen(env)).toBe(true);
    expect(JSON.stringify(profile.binding)).not.toContain(f.root);
  }
  const saved = readBinding(JSON.stringify(a.binding));
  f.write([{ ...f.a, home }]);
  expect(() => resolveProfile(f.root, f.project, saved)).toThrow(/original/);
  f.write([{ ...office, claudeConfigDir: personal }]);
  expect(() => resolveProfile(f.root, f.project, saved)).toThrow(/original/);
  f.write([{ ...office, claudeConfigDir: personal }, f.b]);
  expect(() => loadProfiles(f.root, f.project)).toThrow(/harnesses.json/);
  f.write([office]);
  expect(resolveProfile(f.root, f.project, saved).store).toBe(work);
  chmodSync(work, 0o750);
  expect(() => resolveProfile(f.root, f.project, saved)).toThrow(/claudeConfigDir/);
  rmSync(work, { recursive: true });
  expect(() => resolveProfile(f.root, f.project, saved)).toThrow(/claudeConfigDir/);
  symlinkSync(personal, work);
  expect(() => resolveProfile(f.root, f.project, saved)).toThrow(/claudeConfigDir/);
});

// spec: DMN-1807
test("only Claude can request an existing private directory for its config", () => {
  using f = fixture();
  chmodSync(f.b.home, 0o700);
  for (const kind of ["codex", "antigravity"]) {
    const profile = { ...f.b, kind, login: undefined, sdk: undefined, tools: "native" };
    f.write([profile]);
    expect(loadProfiles(f.root, f.project)).toHaveLength(1);
    f.write([{ ...profile, claudeConfigDir: f.b.home }]);
    expect(() => loadProfiles(f.root, f.project)).toThrow(/claudeConfigDir/);
  }
  for (const claudeConfigDir of ["", null, 33, "./local", join(f.root, "harnesses.json")]) {
    f.write([{ ...f.a, claudeConfigDir }]);
    expect(() => loadProfiles(f.root, f.project)).toThrow(/harnesses.json/);
  }
});

// spec: ARC-014, DMN-1730, DMN-1733
test("each installation owns its home and rejects the other harness's tool declarations", () => {
  using f = fixture();
  const home = f.a.home;
  const names = ["omfp_call", "omfp_catalog", "omfp_eval"];
  const list = names.map((name) => ({ name }));
  const map = Object.fromEntries(names.map((name) => [name, {}]));
  const claude = { status: "connected", tools: list };
  const codex = { runtimeStatus: "connected", tools: map };
  const env = { CLAUDE_CONFIG_DIR: "unselected", CODEX_HOME: "unselected", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" };
  expect(profileEnvironment("claude", { home }, env)).toEqual({ HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") });
  expect(profileEnvironment("codex", { home }, env)).toEqual({ HOME: home, CODEX_HOME: join(home, ".codex") });
  expect(installations.claude.state(claude, names)).toBe("ready");
  expect(installations.codex.state(codex, names)).toBe("ready");
  expect(installations.claude.state(codex, names)).toBe("unavailable");
  expect(installations.codex.state(claude, names)).toBe("unavailable");
  expect(Object.isFrozen(installations.codex)).toBe(true);
  expect(Object.isFrozen(installations)).toBe(true);
});

// spec: DMN-1813, DMN-1804, PRT-656
test("Antigravity takes one local executable, its own store and no unverifiable account claims", () => {
  using f = fixture();
  const agy = { ...f.a, kind: "antigravity", sdk: undefined, login: undefined, command: ["/opt/agy"] };
  chmodSync(agy.home, 0o700);
  f.write([agy]);
  const [profile] = loadProfiles(f.root, f.project);
  if (!profile) throw new Error("A configured local Antigravity account should be selectable.");
  const { identity } = profile.binding;
  expect(identity).toMatchObject({ kind: "antigravity", tools: "native", checksLogin: false });
  expect(
    profileEnvironment(identity.kind, profile, {
      GEMINI_API_KEY: "omit",
      GEMINI_HOME: "/other",
      GOOGLE_APPLICATION_CREDENTIALS: "omit",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
      AGY_ACP_FORCE_FILE_STORAGE: "0",
      AGY_CLI_DISABLE_AUTO_UPDATE: "false",
      SSH_CONNECTION: "not-an-auth-method",
    }),
  ).toEqual({
    HOME: agy.home,
    GEMINI_HOME: join(agy.home, ".gemini"),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  });
  f.write([{ ...agy, tools: "omfp" }]);
  const [connected] = loadProfiles(f.root, f.project);
  if (!connected) throw new Error("Missing programmable Antigravity profile");
  expect(readBinding(JSON.stringify(connected.binding)).identity).toEqual({ ...identity, tools: "omfp" });
  expect(() => resolveProfile(f.root, f.project, profile.binding)).toThrow(/original/);
  for (const change of [{ tools: "unknown" }, { checksLogin: true }, { tools: "omfp", checksLogin: true }]) {
    expect(() => readBinding(JSON.stringify({ ...profile.binding, identity: { ...identity, ...change } }))).toThrow(
      /binding/,
    );
  }
  for (const change of [
    { command: ["/opt/agy", "--extra"] },
    { tools: "unknown" },
    { model: "custom" },
    { login: f.a.login },
    { sdk: f.a.sdk },
  ]) {
    f.write([{ ...agy, ...change }]);
    expect(() => loadProfiles(f.root, f.project)).toThrow(/harnesses.json/);
  }
});

// spec: DMN-1804
test("Antigravity refuses a previous storage policy, a shared directory or a redirected file store", () => {
  using f = fixture();
  const home = f.a.home;
  const command = ["/opt/agy"];
  f.write([{ ...f.a, kind: "antigravity", sdk: undefined, login: undefined, command }]);
  chmodSync(home, 0o700);
  const [profile] = loadProfiles(f.root, f.project);
  if (!profile) throw new Error("Missing private Antigravity profile");
  const { identity } = profile.binding;
  const revision = createHash("sha256")
    .update(JSON.stringify([identity, f.project, { home, command }]))
    .digest("hex");
  expect(() => resolveProfile(f.root, f.project, { version: 1, identity, revision })).toThrow(/original/);
  chmodSync(home, 0o750);
  expect(() => resolveProfile(f.root, f.project, profile.binding)).toThrow(/private|owner.only/);
  chmodSync(home, 0o700);
  expect(resolveProfile(f.root, f.project, profile.binding)).toEqual(profile);
  symlinkSync(f.b.home, join(home, ".gemini"));
  expect(() => loadProfiles(f.root, f.project)).toThrow(/private|owner.only/);
});

// spec: DMN-2030
test("a baseline profile covers the folders directly inside its root, new ones too, and moves no saved grant", () => {
  using f = fixture();
  const { workspaces: _, ...open } = f.a;
  const ids = (cwd: string) => loadProfiles(f.root, cwd).map((p) => p.binding.identity.id);
  f.write([f.a]);
  const [listed] = loadProfiles(f.root, f.project);
  f.write([{ ...open, workspacesIn: [f.root] }, f.b]);
  expect(ids(f.project)).toEqual(["Work", "Home"]);
  expect(loadProfiles(f.root, f.project)[0]?.binding).toEqual(listed?.binding as never);
  const fresh = join(f.root, "fresh");
  const nested = join(fresh, "nested");
  mkdirSync(nested, { recursive: true });
  expect(ids(fresh)).toEqual(["Work"]);
  expect(ids(nested)).toEqual([]);
  expect(ids(f.root)).toEqual([]);
  symlinkSync(nested, join(f.root, "link"));
  expect(ids(join(f.root, "link"))).toEqual([]);
  for (const bad of [open, { ...open, workspacesIn: [] }, { ...open, workspacesIn: ["relative"] }]) {
    f.write([bad]);
    expect(() => loadProfiles(f.root, f.project)).toThrow(/harnesses\.json/);
  }
});

// spec: DMN-2031
test("the baseline order picks the first profile and a workspace overlay goes ahead of it", () => {
  using f = fixture();
  const other = join(f.root, "other");
  mkdirSync(other);
  const both = [f.project, other];
  const profiles = [
    { ...f.a, workspaces: both },
    { ...f.b, workspaces: both },
  ];
  const read = (cwd: string) => {
    const { profiles, preferred } = machine(f.root, cwd);
    return [preferred, ...profiles.map((p) => p.binding.identity.id)];
  };
  f.write(profiles);
  expect(read(f.project)).toEqual([undefined, "Work", "Home"]);
  f.write(profiles, 1, { prefer: ["Home"] });
  expect(read(f.project)).toEqual(["Home", "Home", "Work"]);
  f.write(profiles, 1, { prefer: ["Home"], overlays: [{ workspace: other, prefer: ["Work"] }] });
  expect(read(f.project)).toEqual(["Home", "Home", "Work"]);
  expect(read(other)).toEqual(["Work", "Work", "Home"]);
  // A preference never grants: the next eligible profile takes its place.
  f.write([f.a, { ...f.b, workspaces: [other] }], 1, { prefer: ["Home", "Work"] });
  expect(read(f.project)).toEqual(["Work", "Work"]);
  f.write([f.a, { ...f.b, workspaces: [other] }], 1, { prefer: ["Home"] });
  expect(read(f.project)).toEqual([undefined, "Work"]);
  for (const rest of [
    { prefer: ["Typo"] },
    { prefer: ["Home", "Home"] },
    { overlays: [{ workspace: other, prefer: ["Typo"] }] },
    { overlays: [1, 2].map(() => ({ workspace: other, prefer: ["Home"] })) },
  ]) {
    f.write(profiles, 1, rest);
    expect(() => machine(f.root, f.project)).toThrow(/harnesses\.json/);
  }
});
