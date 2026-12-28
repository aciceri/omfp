/**
 * Where the window sends pages (DMN-182, UI-380, UI-2162). A login's page and links opened directly or from a menu
 * go to the desktop portal's `OpenURI` (the user's handler, started in the session's own environment), else to
 * `xdg-open`. A stub portal on a private session bus and a stub `xdg-open` first on `PATH` record what reaches them; a
 * fake OAuth provider in the daemon runs the login from the welcome. Linux only: macOS has neither.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { type Daemon, startDaemon } from "../../../daemon/src/kernel/daemon.ts";
import { extraProviders } from "../../../daemon/src/pi/models.ts";
import type { Bus } from "../../src/dbus.ts";
import {
  type Cdp,
  cdp,
  isolated,
  LINUX,
  onVirtualDisplay,
  PrivateBus,
  shellCommand,
  temporary,
  until,
  WEB,
} from "./harness.ts";

onVirtualDisplay();

const LOGIN_PAGE = "https://login.example.test/authorize?state=s";
const LINK = "https://elsewhere.example.test/page";
const AWAY = "https://away.example.test/";

type Provider = Parameters<typeof extraProviders.add>[0];

/** An OAuth provider whose login names its page, then waits for the code pasted in the window. */
const fake: Provider = {
  id: "fake-oauth",
  name: "Fake",
  auth: {
    oauth: {
      name: "Fake (OAuth)",
      async login(interaction) {
        interaction.notify({ type: "auth_url", url: LOGIN_PAGE });
        const code = await interaction.prompt({ type: "manual_code", message: "Paste the code" });
        return { type: "oauth", access: code, refresh: "refresh", expires: Date.now() + 3_600_000 };
      },
      refresh: async (credential) => credential,
      toAuth: async (credential) => ({ apiKey: credential.access }),
    },
  },
  getModels: () => [],
  stream: () => {
    throw new Error("no model");
  },
  streamSimple: () => {
    throw new Error("no model");
  },
};

let home: { path: string; dispose(): void };
let bus: PrivateBus;
let portal: Bus;
let daemon: Daemon;
let shell: Subprocess;
let window: Cdp;
/** The URLs the stub portal was asked to open. */
const portalUrls: string[] = [];
/** The file the stub `xdg-open` appends its URL to. */
let xdgLog: string;
const savedHome = process.env.HOME;

const opened = () => (existsSync(xdgLog) ? readFileSync(xdgLog, "utf8").split("\n").filter(Boolean) : []);

beforeAll(async () => {
  if (!LINUX) return;
  home = temporary();
  // No ambient credentials of the user's home: the daemon has no model, so the window shows the welcome.
  process.env.HOME = home.path;
  const bin = join(home.path, "bin");
  mkdirSync(bin);
  xdgLog = join(home.path, "xdg-open.log");
  writeFileSync(join(bin, "xdg-open"), `#!/bin/sh\nprintf '%s\\n' "$1" >> '${xdgLog}'\n`);
  chmodSync(join(bin, "xdg-open"), 0o755);

  bus = await PrivateBus.start(home.path);
  portal = await bus.connect();
  portal.serve("/org/freedesktop/portal/desktop", "org.freedesktop.portal.OpenURI", (member, body) => {
    if (member !== "OpenURI") throw new Error(`no ${member}`);
    portalUrls.push(String(body[1]));
    return { signature: "o", body: [`/org/freedesktop/portal/desktop/request/${portalUrls.length}`] };
  });
  await portal.requestName("org.freedesktop.portal.Desktop");

  extraProviders.add(fake);
  daemon = await startDaemon({
    dataDir: join(home.path, "daemon"),
    home: join(home.path, "workspaces"),
    configDir: join(home.path, "config"),
    webDir: WEB,
  });
  const base = daemon.url.replace(/^ws:/, "http:").replace(/api\/ws$/, "");
  const data = join(home.path, "desktop");
  shell = Bun.spawn(
    shellCommand(
      ["desktop", "--connect", base, "--token", daemon.token, "--data-dir", data],
      ["--remote-debugging-port=0"],
      "300s",
    ),
    {
      env: isolated(home.path, {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        DBUS_SESSION_BUS_ADDRESS: bus.address,
      }),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const active = join(data, "electron", "DevToolsActivePort");
  const devtools = await until(
    "the DevTools port",
    () => existsSync(active) && Number(readFileSync(active, "utf8").split("\n")[0]),
    60_000,
  );
  const target = await until("the window's page", async () => {
    const targets = (await (await fetch(`http://127.0.0.1:${devtools}/json/list`)).json()) as {
      type: string;
      url: string;
      webSocketDebuggerUrl: string;
    }[];
    return targets.find((found) => found.type === "page" && found.url.startsWith(base));
  });
  window = await cdp(target.webSocketDebuggerUrl);
}, 120_000);

afterAll(async () => {
  window?.close();
  shell?.kill("SIGTERM");
  await shell?.exited;
  await daemon?.stop();
  extraProviders.delete(fake);
  portal?.close();
  await bus?.stop();
  home?.dispose();
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
});

/**
 * Clicks the first element of `selector` (whose text has `text`) with the mouse, scrolled into view, once the page shows
 * it on top and in the same place twice in a row (the welcome grows when the daemon's answers arrive).
 */
async function press(selector: string, text?: string, button: "left" | "right" = "left"): Promise<void> {
  let last = "";
  const point = await until<{ x: number; y: number }>(`${selector} ${text ?? ""}`, async () => {
    const found = await window.evaluate<{ x: number; y: number } | false>(`(() => {
      const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find(
        (found) => ${JSON.stringify(text ?? "")} === "" || found.textContent.includes(${JSON.stringify(text ?? "")}),
      );
      if (!element) return false;
      element.scrollIntoView({ block: "nearest" });
      const box = element.getBoundingClientRect();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      return element.contains(document.elementFromPoint(x, y)) && { x, y };
    })()`);
    const settled = found !== false && JSON.stringify(found) === last;
    last = JSON.stringify(found);
    return settled && found;
  });
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await window.send("Input.dispatchMouseEvent", { type, ...point, button, clickCount: 1 });
  }
}

/** Puts a `target="_blank"` link to `url` in the page (in its open dialog, which covers the rest) and clicks it. */
async function clickLink(url: string, button: "left" | "right" = "left"): Promise<void> {
  await window.evaluate(`(() => {
    const link = document.createElement("a");
    link.href = ${JSON.stringify(url)};
    link.target = "_blank";
    link.dataset.testLink = "";
    link.textContent = "a link";
    link.style.cssText = "display:block;padding:8px";
    (document.querySelector("[role=dialog]") ?? document.body).append(link);
  })()`);
  await press("[data-test-link]", undefined, button);
  if (button === "right") await press('[data-target="link"] [role="menuitem"]', "Open link in browser");
  await window.evaluate(`document.querySelector("[data-test-link]").remove()`);
}

// spec: UI-380, DMN-182
// spec-platform: linux
test.skipIf(!LINUX)("the welcome's login opens the provider's page through the desktop portal", async () => {
  // The welcome is whole once it names the keys file (the daemon's `auth.status`).
  await until("the welcome's keys file", () =>
    window.evaluate<boolean>(`document.querySelector("[data-testid=welcome-keys-file]") !== null`),
  );
  await press("[data-testid=welcome] [data-testid=welcome-login]");
  await press("[data-testid=login-picker] [data-testid=login-provider]", "Fake (OAuth)");
  await until("the login page at the portal", () => portalUrls.includes(LOGIN_PAGE));
  expect(portalUrls).toEqual([LOGIN_PAGE]);
  expect(opened()).toEqual([]);
});

// spec: DMN-182
// spec-platform: linux
test.skipIf(!LINUX)("a link off the daemon and a navigation away go to the portal; the page stays", async () => {
  const page = await window.evaluate<string>("location.href");
  await clickLink(LINK);
  await window.evaluate(`location.assign(${JSON.stringify(AWAY)})`);
  await until(
    "the link and the navigation at the portal",
    () => portalUrls.includes(LINK) && portalUrls.includes(AWAY),
  );
  expect(portalUrls.slice(1).sort()).toEqual([AWAY, LINK].sort());
  expect(await window.evaluate<string>("location.href")).toBe(page);
  expect(opened()).toEqual([]);
});

// spec: UI-2162, UI-380
// spec-platform: linux
test.skipIf(!LINUX)("Open link in browser hands the full address to the desktop portal once", async () => {
  const url = "https://elsewhere.example.test:8443/doc?q=two%20words&lang=en#part";
  const page = await window.evaluate<string>("location.href");
  const before = portalUrls.length;
  await clickLink(url, "right");
  await until("the menu's destination at the portal", () => portalUrls.includes(url));
  expect(portalUrls.slice(before)).toEqual([url]);
  expect(await window.evaluate<string>("location.href")).toBe(page);
  expect(opened()).toEqual([]);
});

// spec: UI-380, DMN-182
// spec-platform: linux
test.skipIf(!LINUX)("without a portal on the session bus the pages go to xdg-open", async () => {
  const before = [...portalUrls];
  // The portal leaves the bus: its name has no owner any more.
  portal.close();
  await press("[data-testid=login-input-dialog] [data-testid=login-page-open]");
  await until("the login page at xdg-open", () => opened().includes(LOGIN_PAGE));
  await clickLink(LINK);
  await until("the link at xdg-open", () => opened().includes(LINK));
  expect(opened()).toEqual([LOGIN_PAGE, LINK]);
  expect(portalUrls).toEqual(before);
});
