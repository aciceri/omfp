/** The daemon as the shell sees it, and the tray's model: programs, addresses, ready lines, status, menu. */

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandLine, optionValue, parseReady, plan, program, reachable } from "../../src/daemon.ts";
import { websocketUrl } from "../../src/remote.ts";
import {
  applyIndexEvent,
  menuLabel,
  quitLabel,
  type TrayThread,
  trayIcon,
  trayMenu,
  trayStatus,
  traySummary,
  windowCommand,
} from "../../src/tray-model.ts";

test("the daemon's program is the variable, then the one beside omfp, then PATH", () => {
  const dir = mkdtempSync(join(tmpdir(), "omfp-program-"));
  try {
    const exe = join(dir, "omfp");
    expect(program("/src/main.ts", exe)).toBe("/src/main.ts");
    expect(program(undefined, exe)).toBe("omfp-daemon");
    writeFileSync(join(dir, "omfp-daemon"), "");
    expect(program(undefined, exe)).toBe(join(dir, "omfp-daemon"));
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("the local daemon's plan keeps its listen address and refuses another data directory", () => {
  const local = plan("/d", ["--web", "/web", "--listen", "127.0.0.1:7499"], "omfp-daemon");
  expect(local.listen).toEqual({ host: "127.0.0.1", port: 7499 });
  expect(local.explicitListen).toBe(true);
  expect(commandLine(local, { host: "127.0.0.1", port: 0 })).toEqual([
    "--data",
    "/d",
    "--web",
    "/web",
    "--listen",
    "127.0.0.1:7499",
  ]);
  const defaulted = plan("/d", [], "omfp-daemon");
  expect(defaulted.listen).toEqual({ host: "127.0.0.1", port: 7420 });
  expect(commandLine(defaulted, { host: "127.0.0.1", port: 0 })).toEqual(["--data", "/d", "--listen", "127.0.0.1:0"]);
  expect(() => plan("/d", ["--data", "/e"], "omfp-daemon")).toThrow("--data-dir");
  expect(optionValue(["--data=/a", "--data", "/b"], "--data")).toBe("/b");
});

test("the daemon's ready line gives its address and token", () => {
  expect(parseReady("ws://127.0.0.1:7420/api/ws t0k\n")).toEqual({
    address: { host: "127.0.0.1", port: 7420 },
    token: "t0k",
  });
  expect(parseReady("ws://[::1]:7420/api/ws t0k")?.address).toEqual({ host: "::1", port: 7420 });
  expect(parseReady("http://127.0.0.1:7420/ t0k")).toBeUndefined();
  expect(parseReady("ws://127.0.0.1:7420/api/ws")).toBeUndefined();
  expect(reachable({ host: "0.0.0.0", port: 1 })).toEqual({ host: "127.0.0.1", port: 1 });
  expect(websocketUrl("https://h:1/x")).toBe("wss://h:1/api/ws");
  expect(websocketUrl("h:7420")).toBe("ws://h:7420/api/ws");
});

const thread = (id: string, fields: Partial<TrayThread> = {}): TrayThread => ({
  id,
  title: id,
  needsAttention: false,
  settled: true,
  process: { state: "stopped" },
  archivedAt: null,
  updatedAt: 1,
  ...fields,
});

// spec: UI-217, UI-219
test("the tray counts threads, running ones and those waiting, and picks its icon", () => {
  const status = trayStatus([
    thread("a"),
    thread("b", { process: { state: "running" }, settled: false }),
    thread("c", { process: { state: "starting" } }),
    thread("d", { needsAttention: true, updatedAt: 5, title: "older" }),
    thread("e", { needsAttention: true, updatedAt: 9, title: "" }),
    thread("f", { archivedAt: 3, needsAttention: true }),
  ]);
  expect(traySummary(status)).toBe("5 threads · 2 running · 2 need you");
  expect(status.needYou.map((waiting) => waiting.id)).toEqual(["e", "d"]);
  expect(trayIcon(status)).toBe("attention");
  expect(trayIcon(trayStatus([thread("b", { process: { state: "running" }, settled: false })]))).toBe("running");
  expect(traySummary(trayStatus([thread("a")]))).toBe("1 thread · 0 running · 0 need you");
});

// spec: UI-218, DMN-130
test("the tray menu lists its actions, the status and the waiting threads", () => {
  const status = trayStatus([thread("d", { needsAttention: true, title: "" })]);
  const labels = trayMenu(status).map((item) => (item.separator ? "---" : item.label));
  expect(labels).toEqual([
    "New window",
    "Open in browser",
    "---",
    "1 thread · 0 running · 1 needs you",
    "◆ New thread",
    "---",
    "Quit daemon (stops 1 running thread)",
  ]);
  expect(quitLabel(trayStatus([]))).toBe("Quit daemon");
  expect(menuLabel("x".repeat(70))).toBe(`${"x".repeat(60)}…`);
  expect(windowCommand("/d", "127.0.0.1:7420", "th")).toEqual([
    "desktop",
    "--data-dir",
    "/d",
    "--thread",
    "th",
    "--",
    "--listen",
    "127.0.0.1:7420",
  ]);
});

// spec: DMN-129
test("the tray follows the index's thread events", () => {
  const upserted = applyIndexEvent([thread("a")], { kind: "thread_upserted", thread: thread("b") });
  expect(upserted?.map((known) => known.id)).toEqual(["a", "b"]);
  expect(applyIndexEvent(upserted ?? [], { kind: "thread_removed", threadId: "a" })?.map((known) => known.id)).toEqual([
    "b",
  ]);
  expect(applyIndexEvent([], { kind: "theme_changed" })).toBeUndefined();
});
