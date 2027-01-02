/**
 * The real `omfp desktop` window (Electron) on the TypeScript daemon of the sources, under a virtual X server: the
 * smoke check (TST-033), the background daemon shared by later windows (D-16), the settings portal's colour scheme
 * (UI-195). See `harness.ts` for the isolation.
 */

import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { connect, webSocketConnector } from "../../../client/src/index.ts";
import { logFile, readToken } from "../../src/daemon.ts";
import { DBusError, Variant } from "../../src/dbus.ts";
import { redacted } from "../../src/shell/policy.ts";
import {
  APP,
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

function contents(file: string): string {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

function trayPid(stderr: string): number {
  return Number(/started the daemon \(pid (\d+)\)/.exec(stderr)?.[1] ?? 0);
}

function stopTray(pid: number): void {
  if (pid === 0) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function diagnostics(data: string, output: string): string {
  const tokenPath = join(data, "token");
  const token = existsSync(tokenPath) ? contents(tokenPath).trim() : undefined;
  return redacted(`${output}\nDaemon log:\n${contents(logFile(data))}`, token || undefined);
}

/** Run a smoke window on the daemon of `home/data`; it must print `OMFP_SMOKE_READY` and exit 0. */
async function desktop(home: string, env: Record<string, string>, args: string[]) {
  const data = join(home, "data");
  const output = await run(shellCommand(["desktop", "--data-dir", data, "--", ...args]), isolated(home, env));
  const pid = trayPid(output.stderr);
  if (pid > 0) cleanups.push(() => stopTray(pid));
  if (output.code !== 0 || !output.stdout.includes("OMFP_SMOKE_READY")) {
    throw new Error(diagnostics(data, `omfp desktop failed (${output.code}):\n${output.stdout}\n${output.stderr}`));
  }
  return output;
}

// spec: TST-033
// spec: UI-1231
test("the desktop window renders the shell", async () => {
  const home = place();
  const data = join(home, "data");
  const output = await desktop(home, { OMFP_SMOKE: "1" }, ["--web", WEB, "--home", join(home, "workspaces")]);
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

// spec: ENV-088
test("the shell runs from a folder whose path a URL would escape", async () => {
  const home = place();
  // What `omfp.app` holds of ui/: the shell finds everything from its own place.
  const ui = join(home, "My Apps #1", "ui");
  const app = join(ui, "packages", "desktop");
  for (const part of ["src", "icons", "package.json"]) cpSync(join(APP, part), join(app, part), { recursive: true });
  cpSync(join(APP, "../../package.json"), join(ui, "package.json"));
  const args = ["desktop", "--data-dir", join(home, "data"), "--", "--web", WEB, "--home", join(home, "workspaces")];
  const output = await run(shellCommand(args, [], "90s", app), isolated(home, { OMFP_SMOKE: "1" }));
  expect(output.code).toBe(0);
  // Both come from the window's preload.
  const state = readyState(output);
  expect(state.webViews).toBe("object");
  expect(state.desktop).toMatchObject({ title: "omfp · 1" });
}, 120_000);

// spec: TST-033, DMN-128, UI-1101
test("a second window reuses the background daemon that outlives the first", async () => {
  const home = place();
  const data = join(home, "data");
  const args = ["--web", WEB, "--home", join(home, "workspaces"), "--listen"];
  // Let the daemon bind its port, instead of releasing a pre-bound port and hoping it is still free.
  const first = await desktop(home, { OMFP_SMOKE: "local" }, [...args, "127.0.0.1:0"]);
  // The first window closed; its background daemon still runs (D-16), under the tray (DMN-128).
  const pid = trayPid(first.stderr);
  expect(pid).toBeGreaterThan(0);
  const listen = readyAddress(data);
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

  const second = await desktop(home, { OMFP_SMOKE: "local" }, [...args, listen]);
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

// spec: TST-033, UI-1101
test("a later launch hands its window to the process of the data directory and waits for it", async () => {
  const home = place();
  const data = join(home, "data");
  const args = ["--web", WEB, "--home", join(home, "workspaces"), "--listen"];
  // Keep the first window open. Files let us read its diagnostics even while it runs, without blocking on pipe EOF.
  const stdout = join(home, "first.stdout");
  const stderr = join(home, "first.stderr");
  const first = Bun.spawn(shellCommand(["desktop", "--data-dir", data, "--", ...args, "127.0.0.1:0"], [], "150s"), {
    env: isolated(home),
    stdout: Bun.file(stdout),
    stderr: Bun.file(stderr),
  });
  cleanups.push(async () => {
    first.kill("SIGTERM");
    await first.exited;
    stopTray(trayPid(contents(stderr)));
  });

  try {
    const listen = await until("the daemon's address", () => readyAddress(data));
    const pid = await reportedWindow(data, listen);
    const second = await desktop(home, { OMFP_SMOKE: "local" }, [...args, listen]);
    expect(second.stderr).toContain(`the window opened in the omfp desktop process of ${data} (pid ${pid})`);
    const state = readyState(second);
    expect(state.ready).toBe(true);
    expect(state.desktop).toMatchObject({ pid, title: "omfp · 2" });
    expect(first.exitCode).toBeNull();
  } catch (error) {
    throw new Error(diagnostics(data, `${String(error)}\nFirst desktop:\n${contents(stdout)}\n${contents(stderr)}`), {
      cause: error,
    });
  }
}, 180_000);

/** A lock alone is not a ready primary. Wait for its actual renderer to connect and report its desktop identity. */
async function reportedWindow(data: string, listen: string): Promise<number> {
  const client = connect({
    connector: webSocketConnector(`ws://${listen}/api/ws`),
    client: "omfp/desktop-test",
    token: readToken(data),
  });
  const deadline = setTimeout(() => client.close(), 30_000);
  try {
    return await until("the first window to report to the daemon", async () => {
      const { windows } = await client.call("windows.list", {});
      return windows.find((window) => window.client === "omfp/web" && window.desktop?.title === "omfp · 1")?.desktop
        ?.pid;
    });
  } finally {
    clearTimeout(deadline);
    client.close();
  }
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
    ["--web", WEB, "--home", join(home, "workspaces")],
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
