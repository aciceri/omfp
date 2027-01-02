// What a workspace's host declares or posts never ends the daemon (DMN-1717, DMN-1718): a real workspace host, the
// two init files that ended it before. And the hosts that a broken init file
// left failed, started again once by the reload of the fixed one (DMN-1719).

import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ViewsState } from "@omfp/protocol";
import type { Feature } from "../../src/kernel/context.ts";
import { parsePeers } from "../../src/kernel/peers.ts";
import { EMPTY_REGISTRY, parseRegistry } from "../../src/kernel/workspaces.ts";
import { within } from "../kernel/support.ts";
import { Signals } from "../workspace/harness.ts";
import { call, type ViewsTest, views, viewsTest } from "./support.ts";

const running: ViewsTest[] = [];

afterEach(async () => {
  for (const test of running.splice(0)) await test.stop();
});

// spec: DMN-1718
test("a workspace declaring a widget file that cannot be looked at leaves the daemon serving its other widgets", async () => {
  // A name too long to exist: the file system refuses to look at it.
  const unreadable = join(tmpdir(), `${"n".repeat(5000)}.tsx`);
  const t = await viewsTest({
    ".omfp/init.ts": `export default (ctx) => {
  ctx.widgets.define("notes", ${JSON.stringify(unreadable)});
  ctx.widgets.define("clock", "./clock.tsx");
};
`,
    ".omfp/clock.tsx": "export default () => <span>12:00</span>;\n",
  });
  running.push(t);
  const state = await views(t, "the declared widgets", (shown) => shown.widgets.some(({ name }) => name === "clock"));
  expect(state.widgets.map(({ name }) => name).sort()).toEqual(["clock", "notes"]);
});

// spec: DMN-1718
test("a shown widget edited to import a file that cannot be looked at leaves the daemon up, and recovers once fixed", async () => {
  const t = await viewsTest({
    ".omfp/init.ts": 'export default (ctx) => ctx.widgets.define("clock", "./clock.tsx");\n',
    ".omfp/clock.tsx": "export default () => <span>12:00</span>;\n",
  });
  running.push(t);
  const version = (state: ViewsState) => state.widgets.find(({ name }) => name === "clock")?.version;
  const first = version(await views(t, "the widget", (shown) => version(shown) !== undefined));
  // The change is heard from the file watcher: no call and no host's message is there to fail for it. Bun registers a
  // watcher off the main thread, so a write right after may go unheard: the file is saved again until it is heard.
  const edit = async (text: string, last: string | undefined) => {
    const save = () => writeFileSync(join(t.folder, ".omfp", "clock.tsx"), text);
    save();
    const again = setInterval(save, 100);
    try {
      return version(await views(t, "the edited widget", (shown) => version(shown) !== last));
    } finally {
      clearInterval(again);
    }
  };
  const broken = await edit(
    `import { time } from "./${"n".repeat(5000)}";\nexport default () => <span>{time}</span>;\n`,
    first,
  );
  expect(await call(t, "settings.get", {})).toBeDefined();
  await edit("export default () => <span>12:01</span>;\n", broken);
  expect(await call(t, "widgets.compile", { code: "export default () => null;" })).toBeDefined();
});

// spec: DMN-1717
test("a workspace host posting a registry the kernel cannot take is failed alone, and the daemon goes on answering", async () => {
  const exited = new Signals<string>();
  const observe: Feature = {
    install(k) {
      k.workspaces.onHostExited((workspace) => exited.push(workspace.id));
    },
  };
  const t = await viewsTest(
    {
      ".omfp/init.ts":
        'export default () => {\n  postMessage({ rpc: "notice", name: "workspace.registry", payload: {} });\n};\n',
    },
    { features: [observe] },
  );
  running.push(t);
  expect(await exited.next()).toBe(t.id);
  expect(await call(t, "settings.get", {})).toBeDefined();
});

// spec: DMN-1717
test("every list of a registry is checked, the ones only some hosts send too; a remote workspace needs an HTTP origin", () => {
  const full = { ...EMPTY_REGISTRY, modelProviders: [{ id: "local" }], localWorkspaces: ["/srv/notes"] };
  expect(parseRegistry(full) as unknown).toEqual(full);
  for (const [key, value] of [
    ["views", {}],
    ["jobs", [null]],
    ["methods", [{ origin: "init.ts" }]],
    ["modelProviders", {}],
    ["modelProviders", ["local"]],
    ["localWorkspaces", "/srv/notes"],
    ["localWorkspaces", [7]],
  ] as const) {
    expect(() => parseRegistry({ ...full, [key]: value })).toThrow(`\`${key}\``);
  }
  const peer = { method: "remote.index.1", origin: "https://peer.example", token: "s3cret" };
  expect(parsePeers([peer])).toEqual([peer]);
  expect(parsePeers([])).toEqual([]);
  for (const broken of [
    null,
    {},
    [null],
    [{ ...peer, method: 1 }],
    [{ ...peer, token: undefined }],
    [{ ...peer, origin: "peer.example" }],
    [{ ...peer, origin: "ftp://peer.example" }],
    [{ ...peer, origin: "https://peer.example/" }],
    [{ ...peer, origin: "https://peer.example/omfp" }],
    [{ ...peer, origin: "https://s3cret@peer.example" }],
    [{ ...peer, origin: "https://peer.example?s3cret" }],
    [{ ...peer, origin: "https://peer.example#s3cret" }],
  ]) {
    expect(() => parsePeers(broken)).toThrow(/^(?!.*s3cret).*peers need a list/);
  }
});

// spec: DMN-1717
test("a user host posting remote workspaces the kernel cannot take is failed alone", async () => {
  const exited = Promise.withResolvers<void>();
  const observe: Feature = {
    install(k) {
      k.user.onExited(exited.resolve);
    },
  };
  const t = await viewsTest(
    {},
    {
      features: [observe],
      userInit: {
        "init.ts": 'export default () => {\n  postMessage({ rpc: "notice", name: "user.peers", payload: [{}] });\n};\n',
      },
    },
  );
  running.push(t);
  await exited.promise;
  expect(await call(t, "workspaces.list", {})).toBeDefined();
});

// spec: DMN-1719
test("a call of a failed user host starts it once its restarts' window has room", async () => {
  const exits = new Signals<string>();
  const observe: Feature = {
    install(k) {
      k.user.onExited(() => exits.push("user"));
    },
  };
  // A short window: it has room again soon after the host is left failed, its one restart spent.
  const t = await viewsTest(null, {
    features: [observe],
    userInit: { "init.ts": "process.exit(1);\n" },
    timing: { maxRestarts: 1, restartWindowMs: 1_500 },
  });
  running.push(t);
  await exits.next();
  await exits.next();
  writeFileSync(
    join(t.dir, "config", "init.ts"),
    'export default (ctx) => ctx.methods.define("ping", () => "pong");\n',
  );
  const asked = async () => {
    for (;;) {
      const answer = await call(t, "user.call", { method: "ping", params: null }).catch(String);
      if (answer === "pong") return answer;
      expect(answer).toContain("keeps failing");
      await Bun.sleep(20);
    }
  };
  expect(await within("the user host to start again", asked())).toBe("pong");
});

// spec: DMN-1719
test("hosts a broken init file left failed are refused to calls, and start at the reload of the fixed one", async () => {
  const exits = new Signals<string>();
  const observe: Feature = {
    install(k) {
      k.workspaces.onHostExited(() => exits.push("workspace"));
      k.user.onExited(() => exits.push("user"));
    },
  };
  // The user's init file is loaded by the user host and by each workspace's: it ends both.
  const t = await viewsTest({}, { features: [observe], userInit: { "init.ts": "process.exit(1);\n" } });
  running.push(t);
  // Each host's start and its three restarts.
  for (let exit = 0; exit < 8; exit++) await exits.next();
  const refusal = await call(t, "workspace.call", { workspaceId: t.id, method: "ping", params: null }).then(
    () => undefined,
    (error: unknown) => String(error),
  );
  expect(refusal).toContain("workspace/");
  expect(refusal).toContain("keeps failing and is not started again yet");
  // The user's host says so too, not that its init file lacks the method.
  expect(await call(t, "user.call", { method: "ping", params: null }).catch(String)).toContain(
    "user keeps failing and is not started again yet",
  );
  writeFileSync(
    join(t.dir, "config", "init.ts"),
    'export default (ctx) => ctx.methods.define("ping", () => "pong");\n',
  );
  expect(await call(t, "workspaces.reload_init", {})).toMatchObject({ workspaces: [{ errors: [] }] });
  expect(await call(t, "workspace.call", { workspaceId: t.id, method: "ping", params: null })).toBe("pong");
  expect(await call(t, "user.call", { method: "ping", params: null })).toBe("pong");
});
