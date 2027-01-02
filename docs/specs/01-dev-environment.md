# 01 — Development environment and versions

The dev shell of the flake provides Bun and the tools the daemon and its tests use, plus Electron for the
desktop shell (D-25), at least the version `ui/packages/desktop/package.json` pins even while nixpkgs trails it
(`nix/electron.nix`). JavaScript dependencies come from `ui/bun.lock` through `bun2nix` (`ui/bun.nix`), so builds and
tests run offline under Nix. pi (`@earendil-works/pi-coding-agent` and its `pi-*` packages) and cordis are pinned to
exact versions there (D-23, D-29); upgrading them is a change of its own, with the contract tests of
[06](06-testing.md) as the check.

## Dev shell

`nix develop` gives: Bun (runtime, package manager, test runner), Biome, bun2nix, `fd` and `ripgrep` (pi's `find` and
`grep` tools run them from `PATH`), git, just, jq, actionlint, Chromium and chromedriver (the journeys; on macOS
chromedriver alone, which drives the installed Google Chrome of the same major version), Xvfb, `dbus-daemon` and
Electron (the desktop shell).

| ID | Requirement |
| --- | --- |
| ENV-001 | Every tool needed by `just ci` MUST come from the dev shell; nothing is installed with `cargo install`, `npm` or downloaded by tools at run time. The JavaScript dependencies of `ui/` come from Nix too: `bun2nix` turns `ui/bun.lock` into `ui/bun.nix` (`just gen-bun-nix`, committed; `just check-bun-nix`, run by `just ui-install`, fails when it is stale), Nix builds Bun's install cache from it (`OMFP_BUN_CACHE`), and `just ui-install` runs `bun install --frozen-lockfile --offline` against that cache. |
| ENV-085 | The flake's `nixConfig` MUST name the project's binary cache (`https://omfp.cachix.org`) as `extra-substituters` and, as `extra-trusted-public-keys`, exactly the keys its paths are signed with: its own (`omfp.cachix.org-1:WcxTiZMXSYmi9k6fxowUuIMmszu9aWymk2djl9kXjHc=`) and that of its upstream cache nix-community (`nix-community.cachix.org-1:mB9FSh9qf2dCimDSUo8Zy7bkq5CX+/rkCWyvRCYg3Fs=`), so that Nix ignores none of them; Nix asks the user to accept it (or `--accept-flake-config`). |
| ENV-040 | `nix develop` MUST work on `aarch64-darwin`. The desktop shell MUST link for macOS 14.0 (`otool -l`: `LC_BUILD_VERSION` `minos 14.0`), the floor of WKWebView's data store identifiers; the Info.plist's `LSMinimumSystemVersion` is 14.5, the first WebKit with the `light-dark()` the themes use. |

## Packages

| ID | Requirement |
| --- | --- |
| ENV-068 | `nix build .#omfp-headless` MUST build the TypeScript daemon: `bin/omfp-daemon` runs the daemon's sources with Bun and the dependencies of `ui/bun.lock` (built offline with bun2nix), serving the release web bundle built by Nix from `ui/` unless a later `--web` names another, with `fd` and `ripgrep` first and git last on its `PATH`; `bin/omfp daemon <args>` runs the same daemon. |
| ENV-069 | `nix build .#omfp` (also `packages.default`) MUST build the desktop shell `bin/omfp` with its `desktop` feature beside that daemon's `bin/omfp-daemon`, which `omfp desktop` starts in the background and `omfp daemon` runs; on Linux wrapped by `wrapGAppsHook3` with `webkitgtk_4_1`, `libsoup_3`, `glib-networking` and the GStreamer plug-ins, with a desktop entry and the 512 px icon; on macOS also `Applications/omfp.app`. |
| ENV-066 | The flake MUST export the home-manager module `homeManagerModules.default`: `services.omfp.enable` runs `omfp daemon` as the systemd user service `omfp.service` (options `package`, `extraArgs`), restarted on failure, wanted by `default.target`. It MUST set `OOMPolicy=continue` so an OOM-killed command does not stop the daemon. |
| ENV-067 | On Linux the desktop package MUST ship the systemd user unit `lib/systemd/user/omfp.service` running the package's `bin/omfp daemon` with the settings of ENV-066, including `OOMPolicy=continue`, wanted by `default.target`. |
| ENV-080 | With home-manager's XDG directories on (`xdg.enable`), the home-manager module's unit MUST set `XDG_DATA_HOME` and `XDG_CONFIG_HOME` to `xdg.dataHome` and `xdg.configHome`, so that the daemon keeps its places (DMN-1410) where the session's `omfp` looks for them; without them it sets neither XDG variable. |
| ENV-081 | On macOS the home-manager module's unit runs under SystemL, a systemd-compatible user service manager whose home-manager module makes `systemd.user.services` work there. The unit MUST set `PATH` to the profile's, the user's and the system's program directories, since SystemL has macOS's bare one. Without SystemL (`systemd.user.enable` off), and with `services.omfp.tray` on, the configuration MUST fail with a message that says what to do, instead of installing no service. |
| ENV-082 | On macOS the desktop package's `Applications/omfp.app` MUST be Electron's bundle renamed: its executable, `CFBundleName` and `CFBundleDisplayName` are `omfp`, and `bin/omfp desktop` runs the same bundle, so that the Dock, the menu bar and permission dialogs name omfp and not Electron. |
| ENV-083 | A copy of the desktop package's `Applications/omfp.app` outside the Nix store MUST work like the original: its `Resources/omfp/bin/omfp` runs that package's omfp. |
| ENV-084 | On macOS the home-manager module MUST put a copy of the package's `omfp.app` in `~/Applications`, where Spotlight lists it, and replace that copy whole when the package changes. It MUST leave an `omfp.app` alone that it did not put there, with a warning, and copy nothing when `targets.darwin.copyApps` is on, which copies every app already. |
| ENV-086 | On macOS the Nix desktop package MUST seal the assembled `omfp.app` with an ad-hoc signature under `dev.omfp.desktop`. The Home Manager copy MUST keep the sealed contents intact and keep the installation receipt outside the bundle. |
| ENV-087 | Replacing the module's copy of `omfp.app` (ENV-084) MUST keep the files of an app that is still running until it has quit, and say that it needs reopening: macOS refuses Accessibility control of an app whose executable is gone. A later activation MUST remove the copies nothing runs from. |
| ENV-088 | The desktop shell MUST work from a folder whose path holds spaces or other characters a URL escapes, such as home-manager's `~/Applications/Home Manager Apps`. |

## Release packages

The downloads without Nix, built by one recipe each in the dev shell (`contrib/release/`) and attached to a draft GitHub
release by `.github/workflows/release.yml`:

```sh
just package-linux [out]      # out/omfp-<version>-linux-x86_64.tar.gz and install.sh (x86_64 Linux, no desktop shell)
just package-appimage [out]   # out/omfp-<version>-linux-x86_64.AppImage (x86_64 Linux, the desktop shell)
just package-flatpak [out]    # out/omfp-<version>-linux-x86_64.flatpak (x86_64 Linux, the desktop shell)
just package-macos [out]      # out/omfp-<version>-macos-arm64.dmg and .zip (arm64 Mac); `out` defaults to dist/
```

Every package holds the same tree as the Nix package `omfp-headless`, without a Nix store: upstream's Bun at the dev
shell's version (the flake's nixpkgs `bun.src`), the daemon's packages with `ui/node_modules` installed offline from
the dev shell's Bun cache, the release web bundle, `bin/omfp` and `bin/omfp-daemon` (POSIX sh launchers), and the
static fd, ripgrep and ast-grep releases pinned in `contrib/release/assets.sha256` (pi's `find` and `grep` tools and
omfp's `ast_grep` run them; git comes from the system). Not a `bun build --compile` executable, for the reason
nix/daemon.nix gives. The desktop packages add upstream's Electron at the version `ui/packages/desktop/package.json`
pins, checked against the `checksums.json` of the npm package `electron` that `ui/bun.lock` locks, running as a
packaged app: its `resources/app` (`contrib/release/electron-app`) points the shell at the tree's daemon, and the `omfp`
command passes it `OMFP_ELECTRON_PACKAGED=1`. No packaging tool beyond the dev shell's: squashfs-tools and the pinned
AppImage type2 runtime, flatpak-builder of the flake's nixpkgs, Apple's own tools on the Mac.

| Download | Content |
| --- | --- |
| `omfp-<version>-linux-x86_64.tar.gz` | `omfp-<version>-linux-x86_64/`: the tree (`bin/omfp`, `bin/omfp-daemon`, `bun`, `ui/`, `web/`, `tools/`), `LICENSE`, `README.txt`; x86_64 glibc systems |
| `install.sh` | the installer of ENV-073 for this version |
| `omfp-<version>-linux-x86_64.AppImage` | the tree in `usr/lib/omfp` with Electron in `usr/lib/omfp/electron`; started without arguments it opens `omfp desktop`, with arguments it is the `omfp` command |
| `omfp-<version>-linux-x86_64.flatpak` | the Flatpak `io.github.aciceri.omfp` on `org.freedesktop.Platform` 25.08 with Flathub's `org.electronjs.Electron2.BaseApp`: the tree with Electron in `/app/lib/omfp`, the desktop entry, icon and AppStream metadata; installing it fetches the runtime from Flathub |
| `omfp-<version>-macos-arm64.dmg`, `.zip` | `omfp.app`, Electron's bundle renamed (bundle id `dev.omfp.desktop`): the tree in `Contents/Resources/omfp`, whose `bin/omfp` is the `omfp` command; opened from Finder it runs `omfp desktop` |
| `SHA256SUMS` | the SHA-256 of every download |

The package scripts check what they build; the release workflow runs them, `just ci` does not: the tarball is
unpacked and run outside the dev shell (`omfp --version`; `omfp daemon` on port 0 serving the web UI and answering
`omfp call threads.list`, then stopping on SIGTERM), the AppImage's and the Flatpak's `omfp --version` run (the Flatpak
installed into a Flatpak installation of the build's own, never the user's), and `omfp.app` must contain no Mach-O
linking the Nix store, verify with `codesign --verify --deep --strict` and run its `omfp --version`. Archives are
reproducible where the tools allow (sorted tar entries without owners, every time the commit's).

The AppImage stays mounted only while its process runs, so after `omfp desktop` it keeps running while the daemon and
tray it started in the background still run from it. Chromium's sandbox needs unprivileged user namespaces, which
Ubuntu 24.04's AppArmor withholds from programs without a profile.

The Flatpak is distributed from the GitHub release, not Flathub. Its window runs in the sandbox (Chromium's sandbox
through zypak), but its daemon runs **on the host**: the tree's `omfp-daemon` starts the same tree outside through
`flatpak-spawn --host`, naming it by its host path (`app-path` of `/.flatpak-info`). The Rust daemon ran its omp, git
and the jobs' shells on the host one by one; the TypeScript daemon runs pi in its own process, so pi's tools (bash,
find, grep), git, jobs, terminals and MCP servers are its own children, and running the whole daemon on the host is
what gives them the user's tools, repositories and environment (the session's, as `flatpak-spawn` gives it). The
permission `--talk-name=org.freedesktop.Flatpak` gives the app the user's full access, deliberately. The other
permissions: Wayland or X11, the GPU, PulseAudio (the microphone), the network, the notification and tray buses, and
the home directory, where the daemon's places (`~/.local/share/omfp`, `~/.omfp`, `~/.config/omfp`) are the host's. The
host must run upstream's Bun (an x86_64 glibc system with `/lib64/ld-linux-x86-64.so.2`): not NixOS, which has the
Nix package.

macOS: `omfp.app` is signed ad-hoc (every Mach-O of the tree, then the bundle), not notarized, so macOS refuses it when
a browser downloaded it until the user allows it in System Settings → Privacy & Security → Open Anyway (or removes the
quarantine with `xattr -dr com.apple.quarantine`); `install.sh`'s download opens at once. macOS asks for the microphone
again after each update.

Release notes live in [`CHANGELOG.md`](../../CHANGELOG.md), not the commit log. Add significant user-facing changes
under `Unreleased`, in English, grouped into Added, Changed, Fixed, Removed or Security as needed. Releasing:

1. Set the workspace version in `ui/package.json`.
2. Move the `Unreleased` entries under `## <version> — YYYY-MM-DD`, leaving a fresh `## Unreleased` above it.
3. Preview the notes with `contrib/release/notes.sh v<version>` and commit the release preparation.
4. Push a signed tag `v<version>`: the workflow builds the four packages, then drafts the release.
5. Check the draft and publish it.

Run by hand (Actions → Release → Run workflow, on any branch), the workflow builds the packages as the run's
artifacts only, to try them before a release.

| ID | Requirement |
| --- | --- |
| ENV-071 | `.github/workflows/release.yml` MUST build the packages on a pushed tag `v*` and by hand (then as the run's artifacts only), each in a job of its own running one recipe in the dev shell (`just package-linux`, `just package-appimage`, `just package-flatpak`, `just package-macos` on an arm64 macOS runner); on a tag only, its one job that writes contents attaches them, `install.sh` and `SHA256SUMS` to a draft release. On a tag the packages MUST fail unless it is `v` + the workspace version. |
| ENV-072 | The release notes MUST be the body of the tagged version's dated `CHANGELOG.md` section (a missing, undated or empty section fails before the draft), after a bold line recommending for Linux x86_64 and macOS on Apple silicon, over the `.dmg`, `curl -fsSL https://github.com/aciceri/omfp/releases/download/<tag>/install.sh \| sh`. |
| ENV-073 | The release's `install.sh` (POSIX sh, ASCII) MUST download the machine's package with curl, check it against `SHA256SUMS` and install it: on Linux x86_64 the tarball into `~/.local/lib/omfp` (`OMFP_PREFIX`), `omfp` and `omfp-daemon` linked into `~/.local/bin`; on Apple silicon `omfp.app` into `/Applications` if writable, else `~/Applications` (`OMFP_APPLICATIONS`), quarantine cleared, `omfp` linked. A rerun replaces it; it refuses a mismatch, a running omfp and other platforms. |

## Continuous integration and repository automation

| ID | Requirement |
| --- | --- |
| ENV-042 | CI MUST build and test the macOS desktop on GitHub's arm64 macOS runner on pushes to `master` and on pull requests labeled `ci/macos` (TST-092), whose Cachix daemon pushes the darwin closure (the dev shell, the packages) to the `omfp` cache (on `master` only). |
| ENV-050 | `.github/dependabot.yml` MUST have Dependabot open one grouped weekly pull request (`ci(deps): …`) updating the GitHub Actions of `.github/workflows` and of the composite action `.github/actions/dev-shell` (listed as its own directory, which Dependabot does not scan under `/`). |
| ENV-051 | `.github/workflows/update-flake-lock.yml` MUST open a weekly (and manually dispatchable) pull request `chore(nix): update flake.lock` with `DeterminateSystems/update-flake-lock`, updating every input of the flake, with `contents: write` and `pull-requests: write` on its job only. |
