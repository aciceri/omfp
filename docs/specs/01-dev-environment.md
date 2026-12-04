# 01 — Development environment and versions

The dev shell of the flake provides Bun and the tools the daemon and its tests use, plus Electron for the
desktop shell (D-25). JavaScript dependencies come from `ui/bun.lock` through `bun2nix` (`ui/bun.nix`), so builds and
tests run offline under Nix. pi (`@earendil-works/pi-coding-agent` and its `pi-*` packages) and cordis are pinned to
exact versions there (D-23, D-29); upgrading them is a change of its own, with the contract tests of
[06](06-testing.md) as the check.

## Dev shell

`nix develop` gives: Bun (runtime, package manager, test runner), Biome, bun2nix, `fd` and `ripgrep` (pi's `find` and
`grep` tools run them from `PATH`), git, just, jq, actionlint, Chromium and chromedriver (the journeys), Xvfb,
`dbus-daemon` and Electron (the desktop shell).

| ID | Requirement |
| --- | --- |
| ENV-001 | Every tool needed by `just ci` MUST come from the dev shell; nothing is installed with `cargo install`, `npm` or downloaded by tools at run time. The JavaScript dependencies of `ui/` come from Nix too: `bun2nix` turns `ui/bun.lock` into `ui/bun.nix` (`just gen-bun-nix`, committed; `just check-bun-nix`, run by `just ui-install`, fails when it is stale), Nix builds Bun's install cache from it (`OMFP_BUN_CACHE`), and `just ui-install` runs `bun install --frozen-lockfile --offline` against that cache. |
| ENV-034 | The flake's `nixConfig` MUST name the project's binary cache (`https://omfp.cachix.org`, key `omfp.cachix.org-1:WcxTiZMXSYmi9k6fxowUuIMmszu9aWymk2djl9kXjHc=`) as `extra-substituters`/`extra-trusted-public-keys`; Nix asks the user to accept it (or `--accept-flake-config`). |
| ENV-040 | `nix develop` MUST work on `aarch64-darwin`. The desktop shell MUST link for macOS 14.0 (`otool -l`: `LC_BUILD_VERSION` `minos 14.0`), the floor of WKWebView's data store identifiers; the Info.plist's `LSMinimumSystemVersion` is 14.5, the first WebKit with the `light-dark()` the themes use. |

## Packages

| ID | Requirement |
| --- | --- |
| ENV-068 | `nix build .#omfp-headless` MUST build the TypeScript daemon: `bin/omfp-daemon` runs the daemon's sources with Bun and the dependencies of `ui/bun.lock` (built offline with bun2nix), serving the release web bundle built by Nix from `ui/` unless a later `--web` names another, with `fd` and `ripgrep` first and git last on its `PATH`; `bin/omfp daemon <args>` runs the same daemon. |
| ENV-069 | `nix build .#omfp` (also `packages.default`) MUST build the desktop shell `bin/omfp` with its `desktop` feature beside that daemon's `bin/omfp-daemon`, which `omfp desktop` starts in the background and `omfp daemon` runs; on Linux wrapped by `wrapGAppsHook3` with `webkitgtk_4_1`, `libsoup_3`, `glib-networking` and the GStreamer plug-ins, with a desktop entry and the 512 px icon; on macOS also `Applications/omfp.app`. |
| ENV-066 | The flake MUST export the home-manager module `homeManagerModules.default`: `services.omfp.enable` runs `omfp daemon` as the systemd user service `omfp.service` (options `package`, `extraArgs`), restarted on failure, wanted by `default.target`; `just package` builds a check of the unit it asks for. |
| ENV-067 | On Linux the desktop package MUST ship the systemd user unit `lib/systemd/user/omfp.service` running the package's `bin/omfp daemon` with the settings of ENV-066, wanted by `default.target`. |
| ENV-080 | With home-manager's XDG directories on (`xdg.enable`), the home-manager module's unit MUST set `XDG_DATA_HOME` and `XDG_CONFIG_HOME` to `xdg.dataHome` and `xdg.configHome`, so that the daemon keeps its places (DMN-1410) where the session's `omfp` looks for them; without them it sets none. |

## Release packages

| ID | Requirement |
| --- | --- |
| ENV-060 | `.github/workflows/release.yml` MUST build the packages on a pushed tag `v*` and on `workflow_dispatch`, each in the dev shell with one recipe (`just package-linux`, `just package-flatpak`, `just package-macos`), and on a tag only attach them with `SHA256SUMS` to a draft release; only the release job writes contents. On a tag the packages MUST fail unless it is `v` + the workspace version. Release notes MUST be the body of that version's dated `CHANGELOG.md` section; a missing, undated or empty section fails before the draft (`just check-workflow`). |
| ENV-070 | The release notes MUST start with a bold line recommending, over the `.dmg`, the macOS install command `curl -fsSL https://github.com/aciceri/omfp/releases/download/<tag>/install.sh \| sh`. |

## Continuous integration and repository automation

| ID | Requirement |
| --- | --- |
| ENV-042 | CI MUST build and test the macOS desktop on GitHub's arm64 macOS runner on pushes to `master` and on pull requests labeled `ci/macos` (TST-092), whose Cachix daemon pushes the darwin closure (the dev shell, the packages) to the `omfp` cache (on `master` only). |
| ENV-050 | `.github/dependabot.yml` MUST have Dependabot open one grouped weekly pull request (`ci(deps): …`) updating the GitHub Actions of `.github/workflows` and of the composite action `.github/actions/dev-shell` (listed as its own directory, which Dependabot does not scan under `/`). |
| ENV-051 | `.github/workflows/update-flake-lock.yml` MUST open a weekly (and manually dispatchable) pull request `chore(nix): update flake.lock` with `DeterminateSystems/update-flake-lock`, updating every input of the flake, with `contents: write` and `pull-requests: write` on its job only. |
