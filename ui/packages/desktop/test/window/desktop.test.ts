/**
 * The real `omfp desktop` window (Electron) on the TypeScript daemon of the sources, under a virtual X server: the
 * smoke check (TST-033), the background daemon shared by later windows (D-16), the settings portal's colour scheme
 * (UI-195). See `harness.ts` for the isolation.
 */

import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { DBusError, Variant } from "../../src/dbus.ts";
import {
  PrivateBus as Buses,
  isolated,
  LINUX,
  listening,
  onVirtualDisplay,
  type PrivateBus,
  readyAddress,
  readyState,
  run,
  shellCommand,
  temporary,
  until,
  WEB,
} from "./harness.ts";

onVirtualDisplay();

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function place() {
  const dir = temporary();
  cleanups.push(() => dir.dispose());
  return dir.path;
}

/** `omfp desktop <args>` with `env`; it must print `OMFP_SMOKE_READY` and exit 0. */
async function desktop(home: string, env: Record<string, string>, args: string[]) {
  const output = await run(shellCommand(["desktop", ...args]), isolated(home, env));
  if (output.code !== 0 || !output.stdout.includes("OMFP_SMOKE_READY")) {
    throw new Error(`omfp desktop failed (${output.code}):\n${output.stdout}\n${output.stderr}`);
  }
  return output;
}

// spec: TST-033
// spec: UI-1231
test("the desktop window renders the shell", async () => {
  const home = place();
  const data = join(home, "data");
  const output = await desktop(home, { OMFP_SMOKE: "1" }, [
    "--data-dir",
    data,
    "--",
    "--web",
    WEB,
    "--home",
    join(home, "workspaces"),
  ]);
  const state = readyState(output);
  // The smoke test's own daemon stopped with the window.
  expect(await listening(readyAddress(data))).toBe(false);
  // UI-697: the keys go to the window's page from the start, no click needed.
  expect(state.pageFocus).toBe(true);
  // The window draws the widgets' web pages itself (UI-682); the UI's notifications are granted (DMN-182).
  expect(state.webViews).toBe("object");
  expect(state.notification).toBe("granted");
  expect(state.rtcPeerConnection).toBe("function");
  // UI-1231: the window's own title, bare while the page shows no thread or view, which its page knows with the
  // shell's process and host to report it (PRT-460).
  expect(state.title).toBe("omfp · 1");
  const native = state.desktop as { host: string; pid: number; title: string };
  expect(native).toEqual({ host: hostname(), pid: native.pid, title: "omfp · 1" });
  expect(native.pid).toBeGreaterThan(0);
}, 120_000);

// spec: DMN-128
// spec: UI-1101
test("a second window reuses the background daemon that outlives the first", async () => {
  const home = place();
  const data = join(home, "data");
  const port = await freePort();
  const listen = `127.0.0.1:${port}`;
  const args = ["--data-dir", data, "--", "--web", WEB, "--home", join(home, "workspaces"), "--listen", listen];

  const first = await desktop(home, { OMFP_SMOKE: "local" }, args);
  // The first window closed; its background daemon still runs (D-16), under the tray (DMN-128).
  const pid = Number(/started the daemon \(pid (\d+)\)/.exec(first.stderr)?.[1]);
  expect(pid).toBeGreaterThan(0);
  cleanups.push(() => {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  });
  expect(readyAddress(data)).toBe(listen);
  expect(await listening(listen)).toBe(true);
  // DMN-180, DMN-181: neither the log nor its directory are open to others.
  expect(statSync(data).mode & 0o777).toBe(0o700);
  expect(statSync(join(data, "daemon.log")).mode & 0o777).toBe(0o600);
  // DMN-128: this test has no session bus, which Linux says in the log; macOS has its menu bar item, and says nothing.
  if (LINUX) {
    await until("the tray's note", () =>
      readFileSync(join(data, "daemon.log"), "utf8").includes("omfp daemon: no tray icon: no session bus"),
    );
  }
  // UI-004: the URL a browser opens on the same daemon; with the token only on a terminal, not this pipe (DMN-181).
  const url = `omfp desktop: http://${listen}/ (add #token=<token> from ${join(data, "token")})`;
  expect(first.stdout).toContain(url);

  const second = await desktop(home, { OMFP_SMOKE: "local" }, args);
  expect(second.stderr).toContain(`found the daemon on ${listen}`);
  expect(second.stderr).not.toContain("started the daemon");
  expect(second.stdout).toContain(url);

  // The stop reaches the daemon itself, through the tray's process.
  process.kill(pid, "SIGTERM");
  await until("the daemon to stop", async () => !(await listening(listen)), 20_000);
  // The port closes before the daemon's last line reaches its log.
  await until("the daemon's last line", () =>
    readFileSync(join(data, "daemon.log"), "utf8").includes("omfp daemon: the daemon stopped (0)"),
  );
  // UI-1101: Chromium's profiles live in the data directory; the config folder keeps only the daemon's files.
  expect(existsSync(join(data, "electron"))).toBe(true);
  expect(existsSync(join(data, "tray"))).toBe(true);
  const config = join(home, ".config", "omfp");
  const kept = existsSync(config) ? readdirSync(config) : [];
  expect(kept.filter((name) => name !== "init.ts" && name !== "theme.css")).toEqual([]);
}, 180_000);

test("a later launch hands its window to the process of the data directory and waits for it", async () => {
  const home = place();
  const data = join(home, "data");
  const port = await freePort();
  const listen = `127.0.0.1:${port}`;
  const args = ["--data-dir", data, "--", "--web", WEB, "--home", join(home, "workspaces"), "--listen", listen];
  // The first process keeps its window open (no smoke check) while the second asks for one.
  const first = Bun.spawn(shellCommand(["desktop", ...args]), { env: isolated(home), stdout: "pipe", stderr: "pipe" });
  cleanups.push(async () => {
    first.kill("SIGTERM");
    await first.exited;
    // Its background daemon, under the tray.
    const pid = Number(/started the daemon \(pid (\d+)\)/.exec(await new Response(first.stderr).text())?.[1]);
    if (pid > 0) process.kill(pid, "SIGTERM");
  });
  // The lock is a symlink to `<host>-<pid>`, which exists nowhere: look at the link itself.
  await until(
    "the first process's lock",
    () => lstatSync(join(data, "electron", "SingletonLock"), { throwIfNoEntry: false }) !== undefined,
    60_000,
  );
  const second = await desktop(home, { OMFP_SMOKE: "local" }, args);
  expect(second.stderr).toMatch(/the window opened in the omfp desktop process of .* \(pid \d+\)/);
  expect(readyState(second).ready).toBe(true);
  expect(first.exitCode).toBeNull();
}, 180_000);

async function freePort(): Promise<number> {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = server;
  server.stop(true);
  return port;
}

const PORTAL_PATH = "/org/freedesktop/portal/desktop";
const PORTAL_SETTINGS = "org.freedesktop.portal.Settings";

/**
 * A stub settings portal on `bus`: it answers `org.freedesktop.appearance color-scheme` with `initial`, then, when
 * `then` is given, announces that value with `SettingChanged` right after the answer, as a live switch would.
 */
async function portal(bus: PrivateBus, initial: number, then?: number): Promise<() => void> {
  const connection = await bus.connect();
  connection.serve(PORTAL_PATH, PORTAL_SETTINGS, (member, body) => {
    const [namespace, key] = body;
    if (
      (member !== "ReadOne" && member !== "Read") ||
      namespace !== "org.freedesktop.appearance" ||
      key !== "color-scheme"
    ) {
      throw new DBusError("org.freedesktop.portal.Error.NotFound", "no such setting");
    }
    // Right after the answer, as a live switch on the desktop would.
    if (then !== undefined) {
      setImmediate(() =>
        connection.emit(PORTAL_PATH, PORTAL_SETTINGS, "SettingChanged", "ssv", [
          namespace,
          key,
          new Variant("u", then),
        ]),
      );
    }
    return { signature: "v", body: [new Variant("u", initial)] };
  });
  await connection.requestName("org.freedesktop.portal.Desktop");
  return () => connection.close();
}

/** The page's colour scheme in a smoke window on `bus` (`OMFP_SMOKE_SCHEME=<expected>` waits for it). */
async function schemeOn(bus: PrivateBus, expected: string): Promise<unknown> {
  const home = place();
  const output = await desktop(
    home,
    { OMFP_SMOKE: "1", OMFP_SMOKE_SCHEME: expected, DBUS_SESSION_BUS_ADDRESS: bus.address },
    ["--data-dir", join(home, "data"), "--", "--web", WEB, "--home", join(home, "workspaces")],
  );
  return readyState(output).scheme;
}

// The XDG settings portal on a private session bus: Linux only.
test.skipIf(!LINUX)(
  "the window takes the dark colour scheme of the settings portal",
  async () => {
    const bus = await Buses.start(place());
    cleanups.push(() => bus.stop());
    cleanups.push(await portal(bus, 1));
    expect(await schemeOn(bus, "dark")).toBe("dark");
  },
  120_000,
);

test.skipIf(!LINUX)(
  "the window follows a colour scheme change of the settings portal",
  async () => {
    const bus = await Buses.start(place());
    cleanups.push(() => bus.stop());
    // Dark at startup, then switched to light while the window is open.
    cleanups.push(await portal(bus, 1, 2));
    expect(await schemeOn(bus, "light")).toBe("light");
  },
  120_000,
);
