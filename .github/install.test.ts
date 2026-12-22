// The release's install.sh (contrib/release/install.sh) against a release of stand-in packages served from a temporary
// directory (`OMFP_RELEASE_URL=file://…`), run by dash, a POSIX shell that is not bash, with a temporary HOME; `uname`
// and macOS's tools are stand-ins on PATH. Run by `just check-workflow` (`bun test ./.github`).
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const VERSION = "9.8.7";
/** A Linux install reads every process's command line (one grep each): seconds on a machine running thousands. */
const LINUX_INSTALL_MS = 120_000;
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

// spec: ENV-073
test("is POSIX sh in ASCII only", () => {
  expect([...SCRIPT].every((char) => char.charCodeAt(0) < 0x80)).toBe(true);
  expect(SCRIPT.startsWith("#!/bin/sh\n")).toBe(true);
  expect(
    Bun.spawnSync(["dash", "-n", new URL("../contrib/release/install.sh", import.meta.url).pathname]).exitCode,
  ).toBe(0);
});

// spec: ENV-073
// spec-platform: linux
test.skipIf(process.platform !== "linux")(
  "installs the Linux tarball under ~/.local, checked against SHA256SUMS, and replaces it on a rerun",
  async () => {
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
    // No staging folder left behind.
    expect(readdirSync(join(m.home, ".local", "lib"))).toEqual(["omfp"]);
  },
  LINUX_INSTALL_MS,
);

// spec: ENV-073
// spec-platform: linux
test.skipIf(process.platform !== "linux")(
  "a download that does not match SHA256SUMS installs nothing and keeps the installed omfp",
  async () => {
    const m = machine("Linux", "x86_64");
    await asset(m, `${linuxName}.tar.gz`, linuxFiles("one"));
    expect(install(m).code).toBe(0);
    await asset(m, `${linuxName}.tar.gz`, linuxFiles("two"));
    writeFileSync(join(m.release, "SHA256SUMS"), `${"0".repeat(64)}  ${linuxName}.tar.gz\n`);
    const result = install(m);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(`${linuxName}.tar.gz does not match the release's SHA256SUMS`);
    expect(Bun.spawnSync([join(m.home, ".local", "bin", "omfp")]).stdout.toString()).toBe("omfp one\n");
  },
  LINUX_INSTALL_MS,
);

// spec: ENV-073
// spec-platform: linux
test.skipIf(process.platform !== "linux")(
  "refuses while an omfp of the install runs",
  async () => {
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
  },
  LINUX_INSTALL_MS,
);

// spec: ENV-073
// spec-platform: linux
test.skipIf(process.platform !== "linux")(
  "finds a running omfp of a prefix written with a trailing slash or through a link",
  async () => {
    const m = machine("Linux", "x86_64");
    await asset(m, `${linuxName}.tar.gz`, linuxFiles("one"));
    const prefix = join(m.root, "prefix");
    expect(install(m, { OMFP_PREFIX: prefix }).code).toBe(0);
    symlinkSync(prefix, join(m.root, "link"));
    // The launchers' own view of their folder: its physical path.
    const daemon = join(realpathSync(prefix), "lib", "omfp", "bin", "omfp-daemon");
    const running = Bun.spawn(["sh", "-c", "read -r line", daemon], { stdin: "pipe" });
    try {
      // A link to a folder's child, then `..`: the system resolves it to the folder, not to the link's own folder.
      mkdirSync(join(prefix, "child"));
      mkdirSync(join(m.root, "elsewhere"));
      symlinkSync(join(prefix, "child"), join(m.root, "elsewhere", "child-link"));
      for (const written of [
        `${prefix}/`,
        `${prefix}/./`,
        join(m.root, "link"),
        `${join(m.root, "elsewhere", "child-link")}/..`,
      ]) {
        const result = install(m, { OMFP_PREFIX: written });
        expect(result.code, written).not.toBe(0);
        expect(result.stderr).toContain("is running");
      }
    } finally {
      running.kill();
      await running.exited;
    }
  },
  LINUX_INSTALL_MS,
);

// spec: ENV-073
// spec-platform: linux
test.skipIf(process.platform !== "linux")(
  "stops when it cannot tell whether omfp runs, keeping the installed omfp",
  async () => {
    const m = machine("Linux", "x86_64");
    await asset(m, `${linuxName}.tar.gz`, linuxFiles("one"));
    expect(install(m).code).toBe(0);
    await asset(m, `${linuxName}.tar.gz`, linuxFiles("two"));
    // No grep to run (a shell's "command not found"), or one failing on processes that are still there.
    for (const [status, says] of [
      [127, "grep: 127"],
      [2, "cannot read"],
    ] as const) {
      executable(join(m.stubs, "grep"), `#!/bin/sh\nexit ${status}\n`);
      const result = install(m);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(`cannot tell whether omfp runs (${says}`);
      expect(Bun.spawnSync([join(m.home, ".local", "bin", "omfp")]).stdout.toString()).toBe("omfp one\n");
    }
    // A shell that does not expand globs lists no process.
    rmSync(join(m.stubs, "grep"));
    const unlisted = Bun.spawnSync(["dash", "-f", m.script], {
      env: { HOME: m.home, PATH: `${m.stubs}:${process.env.PATH}`, OMFP_RELEASE_URL: `file://${m.release}` },
    });
    expect(unlisted.exitCode).not.toBe(0);
    expect(unlisted.stderr.toString()).toContain("cannot tell whether omfp runs (cannot list the processes");
    // Failing right before the replacement: the old install stays, the unpacked new one goes.
    const lib = join(m.home, ".local", "lib", "omfp");
    const grep = Bun.which("grep");
    if (grep === null) throw new Error("no grep");
    // Its staging folder is there: the second check.
    executable(
      join(m.stubs, "grep"),
      `#!/bin/sh\nfor staged in "${lib}"/../.omfp-new.*; do [ ! -d "$staged" ] || exit 2; done\nexec "${grep}" "$@"\n`,
    );
    const late = install(m);
    expect(late.code).not.toBe(0);
    expect(late.stderr).toContain("cannot tell whether omfp runs (cannot read");
    expect(Bun.spawnSync([join(m.home, ".local", "bin", "omfp")]).stdout.toString()).toBe("omfp one\n");
    expect(readdirSync(join(m.home, ".local", "lib"))).toEqual(["omfp"]);
  },
  LINUX_INSTALL_MS,
);

// spec: ENV-073
// spec-platform: linux
test.skipIf(process.platform !== "linux")(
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
      // The new install, unpacked, goes too.
      expect(readdirSync(join(m.home, ".local", "lib"))).toEqual(["omfp"]);
    } finally {
      // Ends the waiting shell, if it started: a write to a pipe nobody reads fails at once instead of waiting.
      try {
        const fd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
        writeSync(fd, "\n");
        closeSync(fd);
      } catch {
        // No reader: the install failed before it started.
      }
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
  expect(readFileSync(join(m.root, "xattr.log"), "utf8")).toBe(`-dr com.apple.quarantine ${join(apps, "omfp.app")}\n`);
  expect(Bun.spawnSync([join(m.home, ".local", "bin", "omfp")]).stdout.toString()).toBe("omfp mac\n");
});

// spec: ENV-073
test("on macOS, stops while omfp runs, before and after the download, or when it cannot tell", async () => {
  const m = machine("Darwin", "arm64");
  const apps = join(m.home, "Applications");
  const app = (mark: string) =>
    asset(
      m,
      `omfp-${VERSION}-macos-arm64.zip`,
      { "omfp.app/Contents/Resources/omfp/bin/omfp": `#!/bin/sh\necho omfp ${mark}\n` },
      false,
    );
  await app("one");
  expect(install(m, { OMFP_APPLICATIONS: apps }).code).toBe(0);
  await app("two");
  // pgrep's answers, one per call: running, failing (2), none then running (it started during the download).
  for (const [answers, says] of [
    ["0", "omfp is running"],
    ["2", "cannot tell whether omfp runs (pgrep: 2)"],
    ["1 0", "omfp is running"],
  ] as const) {
    writeFileSync(join(m.root, "pgrep.answers"), answers.split(" ").join("\n"));
    executable(
      join(m.stubs, "pgrep"),
      `#!/bin/sh\nanswer=$(head -n 1 "${m.root}/pgrep.answers")\nsed -i.bak 1d "${m.root}/pgrep.answers"\nexit "\${answer:-1}"\n`,
    );
    const result = install(m, { OMFP_APPLICATIONS: apps });
    expect(result.code, answers).not.toBe(0);
    expect(result.stderr).toContain(says);
    expect(Bun.spawnSync([join(m.home, ".local", "bin", "omfp")]).stdout.toString()).toBe("omfp one\n");
  }
});

// spec: ENV-073
test("on macOS, asks pgrep for the app as given and by its physical folder, as a pattern in any case", async () => {
  const m = machine("Darwin", "arm64");
  const apps = join(m.home, "Apps (Work)");
  await asset(
    m,
    `omfp-${VERSION}-macos-arm64.zip`,
    { "omfp.app/Contents/Resources/omfp/bin/omfp": "#!/bin/sh\necho omfp mac\n" },
    false,
  );
  expect(install(m, { OMFP_APPLICATIONS: apps }).code).toBe(0);
  symlinkSync(apps, join(m.home, "link"));
  executable(
    join(m.stubs, "pgrep"),
    `#!/bin/sh\nprintf '%s|' "$@" >> "${m.root}/pgrep.log"\necho >> "${m.root}/pgrep.log"\nexit 1\n`,
  );
  const written = [`${apps}/`, join(m.home, "link")];
  for (const folder of written) {
    expect(install(m, { OMFP_APPLICATIONS: folder }).code).toBe(0);
  }
  // Every character special to an extended regular expression escaped, the folder's parentheses and dots included;
  // the folder as given and as its physical path, either matching.
  const escaped = (folder: string) => `${folder}/omfp.app/Contents/`.replace(/[.()]/g, "\\$&");
  const physical = escaped(realpathSync(apps));
  const asked = written.flatMap((folder) => {
    const line = `-if|${escaped(folder)}|${physical}|\n`;
    return [line, line];
  });
  expect(readFileSync(join(m.root, "pgrep.log"), "utf8")).toBe(asked.join(""));
});

// spec: ENV-073
// spec-platform: linux
test.skipIf(process.platform !== "linux")(
  "on macOS, finds the running app through the folder's link, its physical path or another case, by a real pgrep",
  async () => {
    const m = machine("Darwin", "arm64");
    const apps = join(m.home, "Applications");
    await asset(
      m,
      `omfp-${VERSION}-macos-arm64.zip`,
      { "omfp.app/Contents/Resources/omfp/bin/omfp": "#!/bin/sh\necho omfp mac\n" },
      false,
    );
    expect(install(m, { OMFP_APPLICATIONS: apps }).code).toBe(0);
    symlinkSync(apps, join(m.home, "link"));
    rmSync(join(m.stubs, "pgrep"));
    const daemon = "omfp.app/Contents/Resources/omfp/bin/omfp-daemon";
    // The install names the folder through a link: the app started through that link, or by its physical folder.
    for (const [started, written] of [
      [join(m.home, "link"), join(m.home, "link")],
      [realpathSync(apps), join(m.home, "link")],
      [realpathSync(apps).toUpperCase(), join(m.home, "link")],
    ] as const) {
      const running = Bun.spawn(["sh", "-c", "read -r line", join(started, daemon)], { stdin: "pipe" });
      try {
        const result = install(m, { OMFP_APPLICATIONS: written });
        expect(result.code, started).not.toBe(0);
        expect(result.stderr).toContain("omfp is running");
      } finally {
        running.kill();
        await running.exited;
      }
    }
  },
);

// spec: ENV-073
test("refuses a platform without a package", () => {
  const m = machine("Linux", "aarch64");
  const result = install(m);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("no omfp package for Linux aarch64");
});
