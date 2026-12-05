/** Desktop daemon admission and fallback (DMN-1450), without contacting a user manager. */

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scopeCommand, startTrayDaemon } from "../../src/daemon-scope.ts";

const bus = { XDG_RUNTIME_DIR: "/run/user/1000" };

// spec: DMN-1450
test("only eligible Linux tray launches try the user manager, passing daemon arguments literally", () => {
  const args = ["--data", "/data with spaces/$HOME", "--listen", "127.0.0.1:0"];
  expect(scopeCommand("omfp-daemon", args, "linux", bus, false)).toEqual([
    "systemd-run",
    "--user",
    "--scope",
    "--collect",
    "--quiet",
    "--property=OOMPolicy=continue",
    "--expand-environment=no",
    "--",
    "/bin/sh",
    "-c",
    'printf x >&3; exec 3>&-; exec "$@"',
    "omfp-scope",
    "omfp-daemon",
    ...args,
  ]);
  expect(scopeCommand("omfp-daemon", args, "darwin", bus, false)).toBeUndefined();
  expect(scopeCommand("omfp-daemon", args, "linux", {}, false)).toBeUndefined();
  expect(scopeCommand("omfp-daemon", args, "linux", bus, true)).toBeUndefined();
  expect(scopeCommand("omfp-daemon", args, "linux", { ...bus, APPIMAGE: "/omfp.AppImage" }, false)).toBeUndefined();
  expect(scopeCommand("omfp-daemon", args, "linux", { ...bus, APPDIR: "/appimage" }, false)).toBeUndefined();
  expect(scopeCommand("omfp-daemon", args, "linux", { ...bus, OMFP_SYSTEMD_SERVICE: "1" }, false)).toBeUndefined();
});

// spec: DMN-1450
// spec-platform: linux
test.skipIf(process.platform !== "linux")("retries directly only if systemd-run fails before admission", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omfp-scope-"));
  const runner = join(dir, "systemd-run");
  try {
    const run = async () => {
      const pids: (number | undefined)[] = [];
      const { child, exited } = await startTrayDaemon(
        "/bin/sh",
        ["-c", "exit 42"],
        (child) => pids.push(child.pid),
        () => true,
        { PATH: dir, XDG_RUNTIME_DIR: dir },
      );
      expect(await exited).toBe(42);
      expect(pids.at(-1)).toBe(child.pid);
      return pids;
    };
    expect(await run()).toHaveLength(2); // runner is missing from PATH
    writeFileSync(runner, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    expect(await run()).toHaveLength(2); // user manager refused the scope
    writeFileSync(runner, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n');
    expect(await run()).toHaveLength(1); // entered the scope, then the daemon failed: don't restart it
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
