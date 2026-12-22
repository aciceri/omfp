// The release's install.sh (contrib/release/install.sh) against a release of stand-in packages served from a temporary
// directory (`OMFP_RELEASE_URL=file://…`), run by dash, a POSIX shell that is not bash, with a temporary HOME; `uname`
// and macOS's tools are stand-ins on PATH. Run by `just check-workflow` (`bun test ./.github`).
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const VERSION = "9.8.7";
/** A Linux install reads every process's command line (one grep each): seconds on a machine running thousands. */
const LINUX_INSTALL_MS = 120_000;
/** A Linux install reads the host's /proc: the Linux machines are simulated on Linux hosts only. */
const onLinux = test.skipIf(process.platform !== "linux");
const SCRIPT = readFileSync(new URL("../contrib/release/install.sh", import.meta.url), "utf8");
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function temporary(): string {
  const dir = mkdtempSync(join(tmpdir(), "omfp-install-test-"));
  dirs.push(dir);
  return dir;
}

function executable(path: string, text: string) {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

/** A machine: HOME, the release's directory, stand-ins of `uname` (as `system`/`machine`) and of macOS's tools. */
function machine(system: string, arch: string) {
  const root = temporary();
  const home = join(root, "home");
  const release = join(root, "release");
  const stubs = join(root, "stubs");
  for (const dir of [home, release, stubs]) mkdirSync(dir, { recursive: true });
  executable(join(stubs, "uname"), `#!/bin/sh\ncase $1 in -s) echo ${system} ;; -m) echo ${arch} ;; esac\n`);
  // macOS's ditto: unpacks a "zip" (a tar here) or copies a folder; xattr says what it was asked; nothing runs.
  executable(
    join(stubs, "ditto"),
    '#!/bin/sh\nif [ "$1" = -x ]; then mkdir -p "$4" && tar -xf "$3" -C "$4"; else cp -R "$1" "$2"; fi\n',
  );
  executable(join(stubs, "xattr"), `#!/bin/sh\necho "$@" >> "${root}/xattr.log"\n`);
  executable(join(stubs, "pgrep"), "#!/bin/sh\nexit 1\n");
  const script = join(root, "install.sh");
  writeFileSync(script, SCRIPT.replaceAll("@VERSION@", VERSION));
  return { root, home, release, stubs, script };
}

type Machine = ReturnType<typeof machine>;

/** Packs `files` (path → content, executable) as the tar.gz (or, for macOS's stand-in ditto, tar) `name` of the release. */
async function asset(m: Machine, name: string, files: Record<string, string>, gzip = true) {
  const stage = join(m.root, `stage-${name}`);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(stage, path, ".."), { recursive: true });
    executable(join(stage, path), content);
  }
  const top = Object.keys(files)[0]?.split("/")[0] ?? "";
  const packed = Bun.spawnSync(["tar", gzip ? "-czf" : "-cf", join(m.release, name), "-C", stage, top]);
  expect(packed.exitCode).toBe(0);
  sums(m);
}

/** The release's SHA256SUMS of every file in it. */
function sums(m: Machine) {
  const lines = [...new Bun.Glob("*").scanSync(m.release)]
    .filter((file) => file !== "SHA256SUMS")
    .sort()
    .map(
      (file) =>
        `${createHash("sha256")
          .update(readFileSync(join(m.release, file)))
          .digest("hex")}  ${file}`,
    );
  writeFileSync(join(m.release, "SHA256SUMS"), `${lines.join("\n")}\n`);
}

function install(m: Machine, env: Record<string, string> = {}) {
  const result = Bun.spawnSync(["dash", m.script], {
    env: {
      HOME: m.home,
      PATH: `${m.stubs}:${process.env.PATH}`,
      OMFP_RELEASE_URL: `file://${m.release}`,
      ...env,
    },
  });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

const linuxName = `omfp-${VERSION}-linux-x86_64`;
const linuxFiles = (mark: string) => ({
  [`${linuxName}/bin/omfp`]: `#!/bin/sh\necho omfp ${mark}\n`,
  [`${linuxName}/bin/omfp-daemon`]: "#!/bin/sh\nexit 0\n",
});

describe("install.sh", () => {
  // spec: ENV-073
  test("is POSIX sh in ASCII only", () => {
    expect([...SCRIPT].every((char) => char.charCodeAt(0) < 0x80)).toBe(true);
    expect(SCRIPT.startsWith("#!/bin/sh\n")).toBe(true);
    expect(
      Bun.spawnSync(["dash", "-n", new URL("../contrib/release/install.sh", import.meta.url).pathname]).exitCode,
    ).toBe(0);
  });

  // spec: ENV-073
  onLinux("installs the Linux tarball under ~/.local, checked against SHA256SUMS, and replaces it on a rerun", async () => {
    const m = machine("Linux", "x86_64");
    await asset(m, `${linuxName}.tar.gz`, linuxFiles("one"));
    const first = install(m);
    expect(first.stderr).not.toContain("omfp install:");
    expect(first.code).toBe(0);
    const lib = join(m.home, ".local", "lib", "omfp");
    expect(readlinkSync(join(m.home, ".local", "bin", "omfp"))).toBe(join(lib, "bin", "omfp"));
    expect(readlinkSync(join(m.home, ".local", "bin", "omfp-daemon"))).toBe(join(lib, "bin", "omfp-daemon"));
    const run = () => Bun.spawnSync([join(m.home, ".local", "bin", "omfp")]).stdout.toString();
    expect(run()).toBe("omfp one\n");

    writeFileSync(join(lib, "stale"), "from the old install");
    await asset(m, `${linuxName}.tar.gz`, linuxFiles("two"));
    expect(install(m).code).toBe(0);
    expect(run()).toBe("omfp two\n");
    expect(existsSync(join(lib, "stale"))).toBe(false);
    expect(existsSync(`${lib}.new`)).toBe(false);
  }, LINUX_INSTALL_MS);

  // spec: ENV-073
  onLinux("a download that does not match SHA256SUMS installs nothing and keeps the installed omfp", async () => {
    const m = machine("Linux", "x86_64");
    await asset(m, `${linuxName}.tar.gz`, linuxFiles("one"));
    expect(install(m).code).toBe(0);
    await asset(m, `${linuxName}.tar.gz`, linuxFiles("two"));
    writeFileSync(join(m.release, "SHA256SUMS"), `${"0".repeat(64)}  ${linuxName}.tar.gz\n`);
    const result = install(m);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(`${linuxName}.tar.gz does not match the release's SHA256SUMS`);
    expect(Bun.spawnSync([join(m.home, ".local", "bin", "omfp")]).stdout.toString()).toBe("omfp one\n");
  }, LINUX_INSTALL_MS);

  // spec: ENV-073
  onLinux("refuses while an omfp of the install runs", async () => {
    const m = machine("Linux", "x86_64");
    await asset(m, `${linuxName}.tar.gz`, linuxFiles("one"));
    expect(install(m).code).toBe(0);
    const lib = join(m.home, ".local", "lib", "omfp");
    // A shell waiting on its input, with the daemon's path in its command line: no child of its own to leave behind.
    const running = Bun.spawn(["sh", "-c", "read -r line", join(lib, "bin", "omfp-daemon")], { stdin: "pipe" });
    try {
      const result = install(m);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(`omfp from ${lib} is running`);
    } finally {
      running.kill();
      await running.exited;
    }
  }, LINUX_INSTALL_MS);

  // spec: ENV-073
  onLinux("finds a running omfp of a prefix written with a trailing slash or through a link", async () => {
    const m = machine("Linux", "x86_64");
    await asset(m, `${linuxName}.tar.gz`, linuxFiles("one"));
    const prefix = join(m.root, "prefix");
    expect(install(m, { OMFP_PREFIX: prefix }).code).toBe(0);
    symlinkSync(prefix, join(m.root, "link"));
    // The launchers' own view of their folder: its physical path.
    const daemon = join(realpathSync(prefix), "lib", "omfp", "bin", "omfp-daemon");
    const running = Bun.spawn(["sh", "-c", "read -r line", daemon], { stdin: "pipe" });
    try {
      for (const written of [`${prefix}/`, `${prefix}/./`, join(m.root, "link")]) {
        const result = install(m, { OMFP_PREFIX: written });
        expect(result.code, written).not.toBe(0);
        expect(result.stderr).toContain("is running");
      }
    } finally {
      running.kill();
      await running.exited;
    }
  }, LINUX_INSTALL_MS);

  // spec: ENV-073
  onLinux(
    "stops when it cannot tell whether omfp runs, keeping the installed omfp",
    async () => {
      const m = machine("Linux", "x86_64");
      await asset(m, `${linuxName}.tar.gz`, linuxFiles("one"));
      expect(install(m).code).toBe(0);
      await asset(m, `${linuxName}.tar.gz`, linuxFiles("two"));
      // No grep to run (a shell's "command not found").
      executable(join(m.stubs, "grep"), "#!/bin/sh\nexit 127\n");
      const result = install(m);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("cannot tell whether omfp runs (grep: 127)");
      expect(Bun.spawnSync([join(m.home, ".local", "bin", "omfp")]).stdout.toString()).toBe("omfp one\n");
    },
    LINUX_INSTALL_MS,
  );

  // spec: ENV-073
  onLinux(
    "checks again before it replaces the install: an omfp started while the package downloaded keeps its files",
    async () => {
      const m = machine("Linux", "x86_64");
      await asset(m, `${linuxName}.tar.gz`, linuxFiles("one"));
      expect(install(m).code).toBe(0);
      await asset(m, `${linuxName}.tar.gz`, linuxFiles("two"));
      const lib = join(m.home, ".local", "lib", "omfp");
      // curl downloads the package, then an omfp of the install starts: a shell waiting on a pipe, not holding the
      // install's output open.
      const fifo = join(m.root, "started.fifo");
      expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
      const curl = Bun.which("curl");
      if (curl === null) throw new Error("no curl");
      executable(
        join(m.stubs, "curl"),
        `#!/bin/sh\n"${curl}" "$@" || exit $?\ncase "$*" in *.tar.gz*) sh -c 'read -r line < "$0"' "${fifo}" "${join(lib, "bin", "omfp-daemon")}" > /dev/null 2>&1 & ;; esac\n`,
      );
      try {
        const result = install(m);
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain(`omfp from ${lib} is running`);
        expect(Bun.spawnSync([join(m.home, ".local", "bin", "omfp")]).stdout.toString()).toBe("omfp one\n");
      } finally {
        // Ends the waiting shell.
        writeFileSync(fifo, "\n");
      }
    },
    LINUX_INSTALL_MS,
  );

  // spec: ENV-073
  test("installs omfp.app on macOS, its quarantine cleared, and links its command", async () => {
    const m = machine("Darwin", "arm64");
    const apps = join(m.home, "Applications");
    await asset(
      m,
      `omfp-${VERSION}-macos-arm64.zip`,
      { "omfp.app/Contents/Resources/omfp/bin/omfp": "#!/bin/sh\necho omfp mac\n" },
      false,
    );
    const result = install(m, { OMFP_APPLICATIONS: apps });
    expect(result.stderr).not.toContain("omfp install:");
    expect(result.code).toBe(0);
    expect(readFileSync(join(m.root, "xattr.log"), "utf8")).toBe(
      `-dr com.apple.quarantine ${join(apps, "omfp.app")}\n`,
    );
    expect(Bun.spawnSync([join(m.home, ".local", "bin", "omfp")]).stdout.toString()).toBe("omfp mac\n");
  });

  // spec: ENV-073
  test("refuses a platform without a package", () => {
    const m = machine("Linux", "aarch64");
    const result = install(m);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("no omfp package for Linux aarch64");
  });
});
