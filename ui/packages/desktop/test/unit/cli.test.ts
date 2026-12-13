// `omfp daemon` (`src/cli.ts`) in front of a stand-in daemon: what a terminal's Ctrl+C does to the daemon.
import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
