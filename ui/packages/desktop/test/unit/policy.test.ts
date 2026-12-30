/** What the desktop window decides without Electron: URLs, navigations, permissions, downloads, zoom, its options. */

import { expect, test } from "bun:test";
import { parseDesktopArgs } from "../../src/shell/options.ts";
import {
  allows,
  browserLine,
  connectBase,
  DEFAULT_DESKTOP,
  desktopConfig,
  downloadsFolder,
  grants,
  guestNavigation,
  guestPermissionList,
  linkedThread,
  navigation,
  numberedPath,
  redacted,
  savesDownload,
  savesRemoteExport,
  startFailurePage,
  windowTitle,
  windowUrl,
  zoomed,
} from "../../src/shell/policy.ts";

// spec: UI-1728
test("only the active remote panel can export a Markdown blob", () => {
  const origin = "https://build.test";
  const url = "blob:https://build.test/uuid";
  expect(savesRemoteExport(url, "notes.md", origin, "text/markdown")).toBe(true);
  expect(savesRemoteExport(url, "notes.md", undefined, "text/markdown")).toBe(false);
  expect(savesRemoteExport(url, "notes.md", "https://build.test:8443", "text/markdown")).toBe(false);
  expect(savesRemoteExport("blob:https://guest.test/uuid", "notes.md", origin, "text/markdown")).toBe(false);
  expect(savesRemoteExport("https://build.test/notes.md", "notes.md", origin, "text/markdown")).toBe(false);
  expect(savesRemoteExport(url, "notes.md.exe", origin, "text/markdown")).toBe(false);
  expect(savesRemoteExport(url, "../notes.md", origin, "text/markdown")).toBe(false);
  expect(savesRemoteExport(url, "notes.md", origin, "text/markdown;charset=utf-8")).toBe(true);
  expect(savesRemoteExport(url, "notes.md", origin, "text/html")).toBe(false);
  expect(savesRemoteExport(url, "notes.md", origin, "text/markdown-other")).toBe(false);
});

test("a daemon that cannot start shows its error and log tail in a data: page", () => {
  const page = startFailurePage(
    "the daemon exited (1), see /d/daemon.log",
    "/d/daemon.log",
    "cannot open the database: <schema 10>",
  );
  for (const shown of [
    "omfp could not start its daemon",
    "the daemon exited (1), see /d/daemon.log",
    "<code>/d/daemon.log</code>",
    "cannot open the database: &lt;schema 10&gt;",
  ]) {
    expect(page).toContain(shown);
  }
  const url = `data:text/html;charset=utf-8,${encodeURIComponent(page)}`;
  expect(navigation(url, "http://127.0.0.1:7420")).toBe("allow");
});

test("arguments after the separator go to the daemon; Chromium's switches are left alone", () => {
  const options = parseDesktopArgs([
    "--ozone-platform=x11",
    "--data-dir",
    "/d",
    "--",
    "--web",
    "/web",
    "--listen",
    "127.0.0.1:0",
  ]);
  expect(options.dataDir).toBe("/d");
  expect(options.daemonArgs).toEqual(["--web", "/web", "--listen", "127.0.0.1:0"]);
  expect(() => parseDesktopArgs(["--connect", "https://h", "--", "--web", "/w"])).toThrow("need the local daemon");
  expect(() => parseDesktopArgs(["stray"])).toThrow("unexpected argument");
});

test("window URLs carry the token and the local flag in the fragment", () => {
  expect(windowUrl("http://127.0.0.1:7420/", "t0k", true, {})).toBe("http://127.0.0.1:7420/#token=t0k&local=1");
  expect(windowUrl("http://127.0.0.1:7420/", "t0k", false, {})).toBe("http://127.0.0.1:7420/#token=t0k");
  for (const [given, expected] of [
    ["https://omfp.example.com", "https://omfp.example.com/"],
    ["http://host:7420/", "http://host:7420/"],
    ["host:7420", "http://host:7420/"],
    ["https://example.com/proxy?x=1#token=old", "https://example.com/proxy/"],
  ] as const) {
    expect(connectBase(given)).toBe(expected);
  }
  expect(windowUrl("https://omfp.example.com/", undefined, false, {})).toBe("https://omfp.example.com/");
  expect(() => connectBase("ws://host:7420")).toThrow();
  expect(() => connectBase("http://")).toThrow();
});

// spec: UI-218, UI-214
test("a window on a thread, or on a workspace with its view and prompt, names them in the fragment", () => {
  expect(windowUrl("http://127.0.0.1:7420/", "t0k", true, { thread: "th-1" })).toBe(
    "http://127.0.0.1:7420/#token=t0k&local=1&thread=th-1",
  );
  expect(windowUrl("http://127.0.0.1:7420/", undefined, false, { thread: "a&b=c#d%" })).toBe(
    "http://127.0.0.1:7420/#thread=a%26b%3Dc%23d%25",
  );
  const { launch } = parseDesktopArgs(["--workspace", "Home", "--view", "web", "--prompt", "Sì, due\nrighe & più"]);
  expect(windowUrl("https://omfp.example.com/", undefined, false, launch)).toBe(
    "https://omfp.example.com/#workspace=Home&view=web&prompt=S%C3%AC%2C%20due%0Arighe%20%26%20pi%C3%B9",
  );
  // A window opens on one thread: an existing one or a workspace's new one; a prompt goes to the new one.
  expect(() => parseDesktopArgs(["--thread", "t1", "--workspace", "Home"])).toThrow();
  expect(() => parseDesktopArgs(["--thread", "t1", "--prompt", "hi"])).toThrow();
  expect(() => parseDesktopArgs(["--prompt", "hi"])).toThrow();
  expect(parseDesktopArgs(["--view", "web"]).launch.view).toBe("web");
});

// spec: UI-1701
test("a standalone launch uses the persistent view route and keeps auth and local flags in the fragment", () => {
  const { launch } = parseDesktopArgs(["--workspace=/a folder/ø", "--standalone", "--view", "a?b#c%"]);
  expect(windowUrl("http://127.0.0.1:7420/", "t0k", true, launch)).toBe(
    "http://127.0.0.1:7420/app/%2Fa%20folder%2F%C3%B8/a%3Fb%23c%25?standalone=1#token=t0k&local=1",
  );
  const base = connectBase("https://omfp.example.com/proxy");
  // The app route is rooted at the origin, not beneath the entry path given to --connect.
  expect(windowUrl(base, "t0k", false, launch)).toBe(
    "https://omfp.example.com/app/%2Fa%20folder%2F%C3%B8/a%3Fb%23c%25?standalone=1#token=t0k",
  );
  expect(windowUrl(base, undefined, false, { workspace: "Home", view: "web" })).toBe(
    "https://omfp.example.com/proxy/#workspace=Home&view=web",
  );
});

// spec: UI-1701
test("standalone requires a workspace and view, and cannot launch a thread or draft", () => {
  expect(() => parseDesktopArgs(["--standalone", "--view", "web"])).toThrow(
    "--standalone needs --workspace and --view",
  );
  expect(() => parseDesktopArgs(["--standalone", "--workspace", "Home"])).toThrow(
    "--standalone needs --workspace and --view",
  );
  expect(() => parseDesktopArgs(["--standalone", "--workspace= ", "--view=web"])).toThrow(
    "--standalone needs --workspace and --view",
  );
  expect(() => parseDesktopArgs(["--standalone", "--workspace=Home", "--view=", "--"])).toThrow(
    "--standalone needs --workspace and --view",
  );
  for (const segment of [".", ".."]) {
    expect(() => parseDesktopArgs(["--standalone", "--workspace=Home", `--view=${segment}`])).toThrow(
      "cannot be dot segments",
    );
    expect(() => parseDesktopArgs(["--standalone", `--workspace=${segment}`, "--view=web"])).toThrow(
      "cannot be dot segments",
    );
  }
  for (const flag of ["--thread", "--prompt"]) {
    expect(() => parseDesktopArgs(["--standalone", "--workspace=Home", "--view=web", `${flag}=`])).toThrow(
      "--standalone cannot be used with --thread or --prompt",
    );
  }
  expect(parseDesktopArgs(["--", "--standalone"]).daemonArgs).toEqual(["--standalone"]);
});

// spec: UI-1705
test("a root thread link launches normal omfp even when connected through a view app", () => {
  expect(
    windowUrl("https://example.test/app/w1/board?standalone=1", "token", false, { thread: "t1", root: true }),
  ).toBe("https://example.test/#token=token&thread=t1");
});

test("the printed URL carries the token only to a terminal", () => {
  expect(browserLine("http://127.0.0.1:7420/", "t0k", "/data/omfp/token", true)).toBe(
    "omfp desktop: http://127.0.0.1:7420/#token=t0k",
  );
  expect(browserLine("http://127.0.0.1:7420/", "t0k", "/data/omfp/token", false)).toBe(
    "omfp desktop: http://127.0.0.1:7420/ (add #token=<token> from /data/omfp/token)",
  );
  expect(browserLine("https://omfp.example.com/", "t0k", undefined, false)).toBe(
    "omfp desktop: https://omfp.example.com/ (add #token=<token>)",
  );
  expect(browserLine("https://omfp.example.com/", undefined, undefined, false)).toBe(
    "omfp desktop: https://omfp.example.com/",
  );
});

// spec: UI-671
test("the window stays on the daemon's origin and widget pages off it", () => {
  const origin = "http://127.0.0.1:7420";
  for (const [target, expected] of [
    ["http://127.0.0.1:7420/#token=t&local=1", "allow"],
    ["http://127.0.0.1:7420/widgets/k/x", "allow"],
    ["about:blank", "allow"],
    ["blob:http://127.0.0.1:7420/1234", "allow"],
    ["https://example.com/docs", "external"],
    ["http://127.0.0.1:7421/", "external"],
    ["http://localhost:7420/", "external"],
    ["mailto:someone@example.com", "external"],
    ["file:///etc/passwd", "deny"],
    ["omfp-notify:?title=x", "deny"],
  ] as const) {
    expect(navigation(target, origin)).toBe(expected);
  }
  expect(guestNavigation("https://example.com/", origin)).toBe(true);
  expect(guestNavigation("http://127.0.0.1:7420/", origin)).toBe(false);
  expect(guestNavigation("file:///etc/passwd", origin)).toBe(false);
});

test("a thread link opened in a new window names its thread", () => {
  const origin = "http://127.0.0.1:7420";
  expect(linkedThread("http://127.0.0.1:7420/#thread=th-1", origin)).toBe("th-1");
  expect(linkedThread("http://127.0.0.1:7420/#token=t&thread=%20th-2%20", origin)).toBe("th-2");
  expect(linkedThread("http://127.0.0.1:7420/#thread=", origin)).toBeUndefined();
  expect(linkedThread("https://example.com/#thread=th-1", origin)).toBeUndefined();
});

// spec: UI-791
test("the window saves only the files its page made, numbered rather than replaced", () => {
  const origin = "http://127.0.0.1:7420";
  expect(savesDownload("blob:http://127.0.0.1:7420/1234", origin)).toBe(true);
  expect(savesDownload("blob:https://example.com/1234", origin)).toBe(false);
  expect(savesDownload("https://example.com/file.zip", origin)).toBe(false);
  const taken = new Set(["/dl/notes.txt", "/dl/notes (1).txt"]);
  expect(numberedPath("/dl", "notes.txt", (path) => taken.has(path))).toBe("/dl/notes (2).txt");
  expect(numberedPath("/dl", "../x", () => false)).toBe("/dl/.._x");
});

test("only the daemon's own top-level page gets permissions, and the microphone for audio only", () => {
  const origin = "http://127.0.0.1:7420";
  const allowed = DEFAULT_DESKTOP.pagePermissions;
  expect(grants("notifications", origin, origin, undefined, allowed)).toBe(true);
  expect(grants("clipboard-read", origin, origin, undefined, allowed)).toBe(true);
  expect(grants("media", origin, origin, ["audio"], allowed)).toBe(true);
  expect(grants("media", origin, origin, ["audio", "video"], allowed)).toBe(false);
  expect(grants("geolocation", origin, origin, undefined, allowed)).toBe(false);
  expect(grants("notifications", "https://example.com", origin, undefined, allowed)).toBe(false);
});

// spec: UI-1100
test("ui.desktop sets the permissions, the popup wait and the downloads folder over the defaults", () => {
  const config = desktopConfig({ pagePermissions: ["camera", "microphone"], popupWait: 30, downloads: "~/Inbox" });
  expect(config).toEqual({
    ...DEFAULT_DESKTOP,
    pagePermissions: ["camera", "microphone"],
    popupWaitMs: 30_000,
    downloads: "~/Inbox",
  });
  expect(desktopConfig({ popupWait: null })).toEqual(DEFAULT_DESKTOP);
  expect(allows(config.pagePermissions, "media", ["audio", "video"])).toBe(true);
  expect(allows(config.pagePermissions, "notifications", undefined)).toBe(false);
  expect(allows(["camera"], "media", ["audio"])).toBe(false);
  expect(allows(["camera"], "media", ["unknown"])).toBe(false);
  expect(downloadsFolder("~/Inbox", "/home/u", "/home/u/Downloads")).toBe("/home/u/Inbox");
  expect(downloadsFolder("/srv/dl", "/home/u", "/home/u/Downloads")).toBe("/srv/dl");
  expect(downloadsFolder(undefined, "/home/u", "/home/u/Téléchargements")).toBe("/home/u/Téléchargements");
  // No XDG download folder: the lookup answers the home, the downloads go to ~/Downloads still.
  expect(downloadsFolder(undefined, "/home/u", "/home/u/")).toBe("/home/u/Downloads");
});

// spec: UI-1612
test("fullscreen is a composited guest default, not a popup, automatic, or host-page permission", () => {
  const defaults = desktopConfig(undefined);
  expect(guestPermissionList(defaults, true)).toEqual(["clipboard-sanitized-write", "fullscreen"]);
  expect(guestPermissionList(defaults, false)).toEqual(["clipboard-sanitized-write"]);
  expect(guestPermissionList(undefined, false)).toEqual(["clipboard-sanitized-write"]);
  expect(defaults.pagePermissions).not.toContain("fullscreen");
  expect(guestPermissionList(desktopConfig({ webPermissions: [] }), true)).toEqual([]);
  expect(guestPermissionList(desktopConfig({ webPermissions: ["geolocation"] }), false)).toEqual(["geolocation"]);
});

test("the owner's token never reaches the log of a window that failed to load", () => {
  const url = windowUrl("http://127.0.0.1:7420/", "s3cret", false, {});
  const error = `Error: ERR_CONNECTION_REFUSED (-102) loading '${url}'`;
  expect(redacted(url, "s3cret")).not.toContain("s3cret");
  expect(redacted(error, "s3cret")).toBe(
    "Error: ERR_CONNECTION_REFUSED (-102) loading 'http://127.0.0.1:7420/#token=<token>'",
  );
  expect(redacted(url, undefined)).toBe(url);
});

// spec: UI-283
test("zoom steps through the browsers' levels", () => {
  expect(zoomed(1, "in")).toBe(1.1);
  expect(zoomed(1, "out")).toBe(0.9);
  expect(zoomed(3, "in")).toBe(3);
  expect(zoomed(0.5, "out")).toBe(0.5);
  expect(zoomed(1.05, "out")).toBe(1);
  expect(zoomed(2.5, "reset")).toBe(1);
});

// spec: UI-1231
test("each window of a process gets a title of its own, readable, with its number", () => {
  expect([1, 2, 12].map((number) => windowTitle(number))).toEqual(["omfp · 1", "omfp · 2", "omfp · 12"]);
});

// spec: UI-1231
test("a window's title leads with what its page shows, before the window's own suffix", () => {
  expect(windowTitle(2, "Fix the parser — omfp")).toBe("Fix the parser — omfp · 2");
  expect(windowTitle(3, "work")).toBe("work — omfp · 3");
  // Nothing to show: the bare suffix.
  for (const page of ["omfp", "", "   ", " — omfp"]) expect(windowTitle(1, page)).toBe("omfp · 1");
  // One line, spaces folded, clipped well under what the daemon keeps of a title (PRT-460).
  expect(windowTitle(1, "  two\n lines\t here — omfp")).toBe("two lines here — omfp · 1");
  const long = windowTitle(12, `${"x".repeat(500)} — omfp`);
  expect(long).toBe(`${"x".repeat(119)}… — omfp · 12`);
  expect(long.length).toBeLessThan(200);
});
