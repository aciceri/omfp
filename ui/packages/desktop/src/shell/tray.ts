/**
 * `omfp daemon --tray <daemon args>` (DMN-128..130, UI-217..219): the daemon's program runs as a child in its own
 * process group; the line it prints once it listens goes on to stdout, then the rest of its output; SIGTERM and SIGHUP
 * reach it as SIGTERM, SIGINT as SIGINT, the icon removed first; the process exits with the daemon's status. Meanwhile
 * Electron's `Tray` shows it (a StatusNotifierItem with its menu on Linux, the menu bar on macOS), following the
 * daemon's thread index live over the protocol. No window: `New window` starts `omfp desktop`.
 */

import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { app, Menu, type MenuItemConstructorOptions, nativeImage, shell, Tray } from "electron";
import { currentProgram, defaultDataDir, formatAddress, note, optionValue, parseReady, reachable } from "../daemon.ts";
import { Bus } from "../dbus.ts";
import { Connection, type Frame } from "../remote.ts";
import {
  applyIndexEvent,
  type TrayAction,
  type TrayThread,
  trayIcon,
  trayMenu,
  trayStatus,
  traySummary,
  windowCommand,
} from "../tray-model.ts";
import { selfCommand } from "./self.ts";

/** How long the tray waits before it follows the daemon's index again. */
const RECONNECT_MS = 2_000;

/** Runs `omfp daemon --tray <args>`; resolves with the daemon's exit status. */
export async function runTray(args: string[]): Promise<number> {
  const dataDir = optionValue(args, "--data") ?? defaultDataDir();
  // Its own Chromium profile, never the windows' (`<data>/electron`), whose process may run beside it.
  app.setPath("userData", join(dataDir, "tray"));
  app.disableHardwareAcceleration();
  const program = currentProgram();
  const child = spawn(program, args, { stdio: ["ignore", "pipe", "inherit"], detached: true });
  let tray: Tray | undefined;
  let stopping = false;
  const removeIcon = () => {
    tray?.destroy();
    tray = undefined;
  };
  const stop = (signal: NodeJS.Signals) => () => {
    stopping = true;
    removeIcon();
    child.kill(signal);
  };
  process.on("SIGTERM", stop("SIGTERM"));
  process.on("SIGHUP", stop("SIGTERM"));
  process.on("SIGINT", stop("SIGINT"));
  // Electron turns SIGTERM and SIGINT into a quit of the app: the daemon stops first, then the process exits with its
  // status (`app.exit`, which no quit handler hears).
  app.on("before-quit", (event) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    event.preventDefault();
    if (!stopping) stop("SIGTERM")();
  });
  const exited = Promise.withResolvers<number>();
  child.once("error", (error) => {
    note(`omfp daemon: cannot run ${program}: ${error.message}`);
    exited.resolve(127);
  });
  child.once("exit", (code, signal) => exited.resolve(code ?? 128 + (signal === "SIGINT" ? 2 : 15)));

  const lines = createInterface({ input: child.stdout });
  const first = await Promise.race([
    new Promise<string>((resolve) => lines.once("line", resolve)),
    exited.promise.then(() => undefined),
  ]);
  const ready = first === undefined ? undefined : parseReady(first);
  if (ready === undefined) {
    child.kill("SIGTERM");
    const status = await exited.promise;
    throw new Error(
      `the daemon ${program} did not say where it listens (${status}): it printed ${JSON.stringify(first ?? "")}`,
    );
  }
  process.stdout.write(`${first}\n`);
  lines.on("line", (line) => process.stdout.write(`${line}\n`));

  const address = formatAddress(reachable(ready.address));
  const target = { url: `ws://${address}/api/ws`, token: ready.token };
  await app.whenReady();
  if (process.platform === "darwin") app.dock?.hide();
  await sayWhyNoIcon();
  if (!stopping) {
    tray = showTray(dataDir, address, ready.token, () => stop("SIGTERM")());
    follow(
      target,
      (threads) => tray !== undefined && update(tray, threads, dataDir, address, ready.token, stop("SIGTERM")),
      () => stopping,
    );
  }
  const status = await exited.promise;
  removeIcon();
  note(`omfp daemon: the daemon stopped (${status})`);
  return status;
}

/** Says once why no tray icon can show (Linux): no session bus, or no StatusNotifierWatcher on it. */
async function sayWhyNoIcon(): Promise<void> {
  if (process.platform !== "linux") return;
  let bus: Bus;
  try {
    bus = await Bus.connect();
  } catch {
    note("omfp daemon: no tray icon: no session bus");
    return;
  }
  try {
    if (!(await bus.hasOwner("org.kde.StatusNotifierWatcher"))) {
      note("omfp daemon: no tray icon yet: no StatusNotifierWatcher on the session bus");
    }
  } finally {
    bus.close();
  }
}

const ICONS = { idle: "tray-idle", running: "tray-running", attention: "tray-attention" } as const;

function image(icon: keyof typeof ICONS): Electron.NativeImage {
  const base = new URL(`../../icons/${ICONS[icon]}-32.png`, import.meta.url).pathname;
  const picture = nativeImage.createFromPath(base);
  picture.addRepresentation({
    scaleFactor: 2,
    buffer: nativeImage.createFromPath(base.replace("-32.png", "-64.png")).toPNG(),
  });
  return picture;
}

function showTray(dataDir: string, address: string, token: string, quit: () => void): Tray {
  const tray = new Tray(image("idle"));
  tray.setTitle("");
  // UI-218: a left click opens a new window.
  tray.on("click", () => openWindow(dataDir, address));
  update(tray, [], dataDir, address, token, quit);
  return tray;
}

function update(tray: Tray, threads: TrayThread[], dataDir: string, address: string, token: string, quit: () => void) {
  const status = trayStatus(threads);
  tray.setImage(image(trayIcon(status)));
  tray.setToolTip(`omfp\n${traySummary(status)}`);
  const act = (action: TrayAction) => {
    if (action.kind === "new-window") openWindow(dataDir, address);
    else if (action.kind === "open-thread") openWindow(dataDir, address, action.thread);
    else if (action.kind === "open-in-browser") void shell.openExternal(`http://${address}/#token=${token}`);
    else {
      note("omfp daemon: quit from the tray");
      quit();
    }
  };
  const template: MenuItemConstructorOptions[] = trayMenu(status).map((item) =>
    item.separator
      ? { type: "separator" }
      : {
          label: item.label.replaceAll("&", "&&"),
          enabled: item.action !== undefined,
          ...(item.action === undefined ? {} : { click: () => act(item.action as TrayAction) }),
        },
  );
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

/** `omfp desktop --data-dir <dir> [--thread <id>] -- --listen <addr>`, detached. */
function openWindow(dataDir: string, address: string, thread?: string): void {
  const [command, prefix] = selfCommand(windowCommand(dataDir, address, thread));
  const child = spawn(command, prefix, { stdio: "ignore", detached: true });
  child.on("error", (error) => note(`omfp daemon: cannot open a window: ${error.message}`));
  child.unref();
}

/**
 * Follows the daemon's `index` topic at `target` (DMN-129): every thread list to `threads`, resubscribing after
 * `resync_required`, connecting again after {@link RECONNECT_MS} when the connection fails; a failure said once until
 * the next success, never while `stopping`.
 */
function follow(
  target: { url: string; token: string },
  threads: (list: TrayThread[]) => void,
  stopping: () => boolean,
): void {
  let said = false;
  const run = async () => {
    try {
      const connection = await Connection.open(target);
      const subscribe = async () => {
        const result = (await connection.call("subscribe", { topic: "index" })) as { state: { threads: TrayThread[] } };
        list = result.state.threads;
        said = false;
        threads(list);
      };
      let list: TrayThread[] = [];
      connection.onFrame((frame: Frame) => {
        if (frame.topic !== "index") return;
        if (frame.type === "resync_required") {
          void subscribe().catch(() => connection.close());
          return;
        }
        const next = applyIndexEvent(list, frame.event);
        if (next === undefined) return;
        list = next;
        threads(list);
      });
      await subscribe();
      throw await connection.closed();
    } catch (error) {
      if (!said && !stopping()) {
        note(
          `omfp daemon: the tray cannot follow the daemon's threads: ${error instanceof Error ? error.message : String(error)}`,
        );
        said = true;
      }
      setTimeout(run, RECONNECT_MS);
    }
  };
  void run();
}
