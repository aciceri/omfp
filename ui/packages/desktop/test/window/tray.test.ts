/**
 * `omfp daemon --tray` (TST-061): the TypeScript daemon under the tray icon of the desktop shell, on a private
 * session bus with a stub StatusNotifierWatcher (never the user's), under a virtual X server.
 */

import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { parseReady } from "../../src/daemon.ts";
import type { Bus } from "../../src/dbus.ts";
import { DBusError, Variant } from "../../src/dbus.ts";
import { Connection } from "../../src/remote.ts";
import {
  isolated,
  LINUX,
  listening,
  onVirtualDisplay,
  PrivateBus,
  shellCommand,
  shellPid,
  temporary,
  until,
} from "./harness.ts";

onVirtualDisplay();

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const WATCHER = "org.kde.StatusNotifierWatcher";
const WATCHER_PATH = "/StatusNotifierWatcher";
const PROPERTIES = "org.freedesktop.DBus.Properties";

/** A stub watcher on `bus`: what registers with it. */
async function watcher(bus: PrivateBus): Promise<{ registered: { sender: string; service: string }[] }> {
  const connection = await bus.connect();
  cleanups.push(() => connection.close());
  const state = { registered: [] as { sender: string; service: string }[] };
  connection.serve(WATCHER_PATH, WATCHER, (member, body, message) => {
    if (member === "RegisterStatusNotifierItem") {
      state.registered.push({ sender: message.sender ?? "", service: String(body[0]) });
      return { signature: "", body: [] };
    }
    if (member === "RegisterStatusNotifierHost") return { signature: "", body: [] };
    throw new DBusError("org.freedesktop.DBus.Error.UnknownMethod", member);
  });
  const properties: Record<string, Variant> = {
    IsStatusNotifierHostRegistered: new Variant("b", true),
    ProtocolVersion: new Variant("i", 0),
    RegisteredStatusNotifierItems: new Variant("as", []),
  };
  connection.serve(WATCHER_PATH, PROPERTIES, (member, body) => {
    if (member === "Get") {
      const value = properties[String(body[1])];
      if (value === undefined) throw new DBusError("org.freedesktop.DBus.Error.UnknownProperty", String(body[1]));
      return { signature: "v", body: [value] };
    }
    if (member === "GetAll") return { signature: "a{sv}", body: [new Map(Object.entries(properties))] };
    throw new DBusError("org.freedesktop.DBus.Error.UnknownMethod", member);
  });
  await connection.requestName(WATCHER);
  return state;
}

/** Where the item lives: a registration names a bus name (`:1.5`, `org.kde.StatusNotifierItem-…`) or a path. */
function item(registration: { sender: string; service: string }): { name: string; path: string } {
  return registration.service.startsWith("/")
    ? { name: registration.sender, path: registration.service }
    : { name: registration.service, path: "/StatusNotifierItem" };
}

async function property(client: Bus, at: { name: string; path: string }, name: string): Promise<unknown> {
  const [value] = await client.call({
    destination: at.name,
    path: at.path,
    interface: PROPERTIES,
    member: "Get",
    signature: "ss",
    body: ["org.kde.StatusNotifierItem", name],
  });
  return value instanceof Variant ? value.value : value;
}

type Layout = [number, Map<string, Variant>, Variant[]];

/** The menu's entries: `[id, label]`, `---` for a separator. */
async function entries(client: Bus, name: string, menu: string): Promise<[number, string][]> {
  const [, layout] = (await client.call({
    destination: name,
    path: menu,
    interface: "com.canonical.dbusmenu",
    member: "GetLayout",
    signature: "iias",
    body: [0, -1, []],
  })) as [number, Layout];
  const flat: [number, string][] = [];
  const walk = (node: Layout) => {
    for (const child of node[2]) {
      const entry = child.value as Layout;
      const type = entry[1].get("type")?.value;
      if (entry[1].get("visible")?.value === false) continue;
      flat.push([
        entry[0],
        type === "separator" ? "---" : String(entry[1].get("label")?.value ?? "").replaceAll("_", ""),
      ]);
      walk(entry);
    }
  };
  walk(layout);
  return flat;
}

// spec: TST-061, DMN-128, DMN-129, DMN-130, UI-217, UI-218
// The StatusNotifierItem on a private session bus: Linux only (macOS has the menu bar).
// spec-platform: linux
test.skipIf(!LINUX)(
  "the tray registers, shows its menu, follows the threads and quits the daemon",
  async () => {
    const dir = temporary();
    cleanups.push(() => dir.dispose());
    const bus = await PrivateBus.start(dir.path);
    cleanups.push(() => bus.stop());
    const state = await watcher(bus);
    const home = dir.path;
    const daemon = Bun.spawn(
      shellCommand([
        "tray",
        "--data",
        join(home, "data"),
        "--home",
        join(home, "workspaces"),
        "--config",
        join(home, "config"),
        "--listen",
        "127.0.0.1:0",
      ]),
      { env: isolated(home, { DBUS_SESSION_BUS_ADDRESS: bus.address }), stdout: "pipe", stderr: "pipe" },
    );
    cleanups.push(async () => {
      daemon.kill("SIGTERM");
      await daemon.exited;
    });
    const reader = daemon.stdout.getReader();
    let line = "";
    while (!line.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`no line: ${await new Response(daemon.stderr).text()}`);
      line += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    const ready = parseReady(line.split("\n")[0] ?? "");
    if (ready === undefined) throw new Error(`the tray printed ${line}`);
    const address = `127.0.0.1:${ready.address.port}`;

    const registration = await until("a registration", () => state.registered[0]);
    expect(registration.sender.startsWith(":")).toBe(true);
    const client = await bus.connect();
    cleanups.push(() => client.close());
    const at = item(registration);
    // UI-217: the status as the tooltip, under the title.
    const tooltip = (await property(client, at, "ToolTip")) as unknown[];
    expect(JSON.stringify(tooltip)).toContain("0 threads · 0 running · 0 need you");
    const menu = String(await property(client, at, "Menu"));
    // UI-218: the menu.
    expect((await entries(client, at.name, menu)).map(([, label]) => label)).toEqual([
      "New window",
      "Open in browser",
      "---",
      "0 threads · 0 running · 0 need you",
      "---",
      "Quit daemon",
    ]);

    // A thread created over the protocol reaches the tray through the daemon's `index` topic (DMN-129).
    const protocol = await Connection.open({ url: `ws://${address}/api/ws`, token: ready.token });
    await protocol.call("threads.create", { workspace: { new: { name: "w" } }, title: "fix_it" });
    protocol.close();
    const updated = await until("the new status", async () => {
      const labels = await entries(client, at.name, menu);
      return labels.some(([, label]) => label.startsWith("1 thread · ")) ? labels : undefined;
    });

    // DMN-130: Quit daemon stops it as SIGTERM does.
    const quit = updated.find(([, label]) => label.startsWith("Quit daemon"));
    expect(quit).toBeDefined();
    await client.call({
      destination: at.name,
      path: menu,
      interface: "com.canonical.dbusmenu",
      member: "Event",
      signature: "isvu",
      body: [quit?.[0] ?? 0, "clicked", new Variant("i", 0), 0],
    });
    expect(await daemon.exited).toBe(0);
    const stderr = await new Response(daemon.stderr).text();
    expect(stderr).toContain("omfp daemon: quit from the tray");
    expect(stderr).toContain("omfp daemon: the daemon stopped (0)");
    expect(await listening(address)).toBe(false);
  },
  120_000,
);

// spec: DMN-128
test("without a session bus the daemon runs without a tray", async () => {
  const dir = temporary();
  cleanups.push(() => dir.dispose());
  const home = dir.path;
  const daemon = Bun.spawn(
    shellCommand(["tray", "--data", join(home, "data"), "--home", join(home, "workspaces"), "--listen", "127.0.0.1:0"]),
    { env: isolated(home), stdout: "pipe", stderr: "pipe" },
  );
  cleanups.push(async () => {
    if (daemon.exitCode === null) daemon.kill("SIGTERM");
    await daemon.exited;
  });
  const reader = daemon.stdout.getReader();
  let line = "";
  while (!line.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    line += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const ready = parseReady(line.split("\n")[0] ?? "");
  if (!ready)
    throw new Error("The no-bus tray did not report a daemon address, so its HTTP service cannot be checked.");
  const address = `127.0.0.1:${ready.address.port}`;
  // Connect immediately on readiness. A busy runner can take longer than the one-second shutdown
  // probe to serve the first response. Require the actual stylesheet response without retrying.
  const theme = await fetch(`http://${address}/theme.css`, { signal: AbortSignal.timeout(30_000), redirect: "error" });
  await theme.body?.cancel();
  expect(theme.status).toBe(200);
  const shell = await until("the shell's process", () => shellPid(daemon.pid));
  process.kill(shell, "SIGTERM");
  expect(await daemon.exited).toBe(0);
  const stderr = await new Response(daemon.stderr).text();
  // Linux says why no icon shows; macOS has its menu bar item.
  if (LINUX) expect(stderr).toContain("omfp daemon: no tray icon: no session bus");
  expect(await listening(address)).toBe(false);
}, 120_000);
