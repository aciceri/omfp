// `omfp daemon` (`src/cli.ts`) in front of a stand-in daemon: what a terminal's Ctrl+C does to the daemon.
import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const dir = mkdtempSync(join(tmpdir(), "omfp-cli-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A daemon that says each stop signal it gets, and stops at SIGTERM saying how many SIGINTs came before. */
const standIn = join(dir, "omfp-daemon");
writeFileSync(
  standIn,
  `#!${process.execPath}
let ints = 0;
process.on("SIGINT", () => { ints += 1; console.log("INT " + ints); });
process.on("SIGTERM", () => { console.log("TERM " + ints); process.exit(0); });
setInterval(() => {}, 1000);
console.log("ready");
`,
);
chmodSync(standIn, 0o755);

// spec: DMN-1120
test("a terminal's Ctrl+C reaches the daemon once, through `omfp daemon`", async () => {
  // The launcher leads a process group of its own, as a shell's foreground job does.
  const launcher = spawn(process.execPath, [resolve(import.meta.dir, "../../src/cli.ts"), "daemon"], {
    env: { ...process.env, OMFP_DAEMON_BIN: standIn },
    stdio: ["ignore", "pipe", "inherit"],
    detached: true,
  });
  const lines = createInterface({ input: launcher.stdout });
  const seen: string[] = [];
  const waiting = new Set<() => void>();
  lines.on("line", (line) => {
    seen.push(line);
    for (const wake of waiting) wake();
  });
  const line = async (match: (line: string) => boolean) => {
    for (;;) {
      const found = seen.find(match);
      if (found !== undefined) return found;
      const { promise, resolve: wake } = Promise.withResolvers<void>();
      waiting.add(wake);
      await promise;
      waiting.delete(wake);
    }
  };
  const exited = Promise.withResolvers<number | null>();
  launcher.once("exit", (code) => exited.resolve(code));
  await line((text) => text === "ready");
  // Ctrl+C: SIGINT to the terminal's foreground group.
  process.kill(-(launcher.pid ?? 0), "SIGINT");
  await line((text) => text.startsWith("INT"));
  // Then a stop: the launcher passes it on after the SIGINT it already passed on.
  launcher.kill("SIGTERM");
  expect(await line((text) => text.startsWith("TERM"))).toBe("TERM 1");
  expect(await exited.promise).toBe(0);
});

function daemonCommand(root: string, ...args: string[]) {
  const command = resolve(import.meta.dir, "../../src/cli.ts");
  const paths = ["--data", join(root, "store"), "--config", join(root, "config"), "--home", join(root, "projects")];
  const cmd = [process.execPath, command, "daemon", ...paths, "--listen", "127.0.0.1:0", ...args];
  const binary = resolve(import.meta.dir, "../../../daemon/src/main.ts");
  return Bun.spawnSync(cmd, {
    env: { ...process.env, OMFP_DAEMON_BIN: binary, OMFP_ELECTRON: join(dir, "no-tray") },
    timeout: 10000,
  });
}

// spec: DMN-1793
test("daemon help explains native profiles and migration before starting a tray or opening a store", () => {
  const root = join(dir, "pilot");
  for (const flags of [["--help"], ["--tray", "-h"]]) {
    const result = daemonCommand(root, ...flags);
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");
    const help = result.stdout.toString();
    for (const word of ["omfp daemon", "--config", "harnesses.json", "--no-pi", "--data", "back up"])
      expect(help).toContain(word);
    expect(existsSync(root)).toBe(false);
  }
});

// spec: DMN-1793
test("rejected daemon options leave the store alone and keep raw arguments out of diagnostics", () => {
  const root = join(dir, "rejected");
  for (const [reason, ...flags] of [
    ["--no-pi", "--no-pi", "--model", "private-value"],
    ["unknown", "--private-value"],
    ["missing", "--token"],
    ["named options", "private-value"],
    ["provider/id", "--model", "private-value"],
    ["minutes", "--idle-timeout", "private-value"],
    ["port", "--listen", "private-value"],
  ] as const) {
    const result = daemonCommand(root, ...flags);
    expect(result.exitCode).toBe(2);
    expect(result.stdout.toString()).toBe("");
    const message = result.stderr.toString();
    expect(message).toContain(reason);
    expect(message).toContain("No daemon started");
    expect(message).toContain("omfp daemon --help");
    expect(message).not.toContain("private-value");
    expect(message).not.toContain("TypeError");
    expect(existsSync(root)).toBe(false);
  }
});

// spec: UI-1701
test("omfp usage shows the standalone desktop launch syntax", () => {
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../../src/cli.ts"), "--help"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("--standalone --workspace <ws> --view <id>");
});

test("a packaged Electron runs the shell as its own app, given no app folder", async () => {
  const { shellCommand } = await import("../../src/cli.ts");
  const folder = resolve(import.meta.dir, "../..");
  expect(shellCommand("desktop", ["--view", "x"], { OMFP_ELECTRON: "/e/electron" })).toEqual([
    "/e/electron",
    [folder, "desktop", "--view", "x"],
  ]);
  expect(
    shellCommand("tray", ["--listen", "127.0.0.1:0"], { OMFP_ELECTRON: "/e/omfp", OMFP_ELECTRON_PACKAGED: "1" }),
  ).toEqual(["/e/omfp", ["tray", "--listen", "127.0.0.1:0"]]);
  expect(shellCommand("desktop", [], {})).toEqual(["electron", [folder, "desktop"]]);
});
