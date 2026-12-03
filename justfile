# Development tasks. Run inside the dev shell (`nix develop`).

# List recipes
default:
    @just --list

# JavaScript dependencies of ui/ exactly as locked in ui/bun.lock, offline from the dev shell's Bun cache, which Nix
# builds from ui/bun.nix (ENV-001); the cache is read-only, bun copies the packages into ui/node_modules
ui-install: check-bun-nix
    cd ui && BUN_INSTALL_CACHE_DIR="${OMFP_BUN_CACHE:?run inside the dev shell (nix develop)}" \
        bun install --frozen-lockfile --offline

# Regenerate ui/bun.nix from ui/bun.lock (after every `bun add`/`bun update`, then re-enter the dev shell)
gen-bun-nix:
    cd ui && bun2nix -o bun.nix && nixfmt bun.nix

# spec: ENV-001 — ui/bun.nix matches ui/bun.lock
check-bun-nix:
    cd ui && bun2nix | nixfmt - | diff -u bun.nix - || { echo 'ui/bun.nix is stale: run `just gen-bun-nix`' >&2; exit 1; }

# The fast TypeScript tests without a daemon of their own (`bun run test:plain` in ui/: protocol, core, client, daemon,
# devtools); the client's transport suite needs the test daemon `test-ts` starts, so it fails here. Arguments go to
# `bun test`, e.g. a path: `just test packages/core`
test *args: ui-install
    cd ui && if [ -z "{{ args }}" ]; then bun run test:plain; else bun test {{ args }}; fi

# spec: TST-030, TST-120 — every TypeScript test once, with coverage (L0..L4): `test:plain` with the client's
# transport suite against the test daemon started here (ui/packages/daemon/examples/test-daemon.ts, fake hosts), then
# `test:dom` (kit, app and site components in happy-dom); their LCOV reports go to target/bun-coverage/{plain,dom}/
# and `cov` gates them
test-ts: ui-install
    #!/usr/bin/env bash
    set -euo pipefail
    data=$(mktemp -d)
    coproc daemon { cd ui && exec bun packages/daemon/examples/test-daemon.ts "$data"; }
    trap 'kill "$daemon_PID" 2>/dev/null; wait "$daemon_PID" 2>/dev/null || true; rm -rf "$data"' EXIT
    read -r url token <&"${daemon[0]}"
    out="$PWD/target/bun-coverage"
    rm -rf "$out"
    cd ui
    export OMFP_TEST_DAEMON_URL="$url" OMFP_TEST_DAEMON_TOKEN="$token"
    bun run test:plain --coverage --coverage-reporter=lcov --coverage-dir="$out/plain"
    bun run test:dom --coverage --coverage-reporter=lcov --coverage-dir="$out/dom"
    cd ..
    {{ quote(just_executable()) }} --justfile {{ quote(justfile()) }} cov

# spec: TST-120 — line coverage floors on the reports of `test-ts` (TST-005: a floor, never a goal, set just under the
# lines covered): ≥ 96% for the reducer, ≥ 94% for the view models, ≥ 91% for the client, ≥ 86% for the dev tools (their
# command lines run untested), ≥ 83% for the daemon; the summary goes to target/bun-coverage/gate.txt
cov:
    #!/usr/bin/env bash
    set -euo pipefail
    out=target/bun-coverage
    [[ -f $out/plain/lcov.info && -f $out/dom/lcov.info ]] || { echo "no coverage reports: run \`just test-ts\`" >&2; exit 1; }
    cd ui
    {
        bun packages/devtools/src/coverage-gate.ts "../$out/plain/lcov.info" \
            packages/core/src=96 packages/devtools/src=86 packages/client/src=91 packages/daemon/src=83 || status=$?
        bun packages/devtools/src/coverage-gate.ts "../$out/dom/lcov.info" packages/app/src/vm=94 || status=$?
        exit "${status:-0}"
    } | tee "../$out/gate.txt"
    exit "${PIPESTATUS[0]}"

# Contract tests of the pinned pi (L3): a real pi session against the fake LLM over loopback
# (ui/packages/daemon/test/contract)
test-contract: ui-install
    cd ui && bun test packages/daemon/test/contract

# spec: TST-113 — end-to-end journeys (L5, ui/packages/e2e): headless Chromium through chromedriver on the web bundle,
# the daemon in process with a scripted model; their screenshots for a look by eye go to a new directory of the run (or
# `OMFP_SCREENSHOT_DIR`)
test-e2e: ui-install (with-web-bundle 'export OMFP_SCREENSHOT_DIR="${OMFP_SCREENSHOT_DIR:-$(mktemp -d /tmp/omfp-shots-XXXXXX)}"; echo "screenshots: $OMFP_SCREENSHOT_DIR"; cd ui && bun test packages/e2e')

# spec: TST-033, TST-090, ENV-040, TST-061, DMN-128, DMN-129, DMN-130, UI-217, UI-219 — the desktop shell (`--features
# desktop`): its unit tests, its window tests, on Linux (WebKitGTK) under `xvfb-run`, on macOS (WKWebView; the darwin
# dev shell) on the logged-in user's screen, the tray of `omfp daemon --tray` on a private session bus (Linux) and
# `omfp theme set`, all on the TypeScript daemon of the sources (`OMFP_DAEMON_BIN`); one test at a time, as parallel
# `xvfb-run -a` can pick the same display
test-desktop: ui-install (with-web-bundle "OMFP_DAEMON_BIN=\"$PWD/ui/packages/daemon/src/main.ts\" cargo nextest run -p omfp --features desktop --test-threads 1")

# spec: TST-074 — `command` with a web bundle of its own in `OMFP_WEB_BUNDLE`: the one given (`just ci` builds it once for its
# recipes, TST-113), else a release bundle built into a temporary directory.
# Never `ui/packages/app/dist`: another `just build-web` deletes and rebuilds it, and a test serving it meanwhile gets
# 404 pages.
[private]
with-web-bundle command:
    #!/usr/bin/env bash
    set -euo pipefail
    if [[ -z "${OMFP_WEB_BUNDLE:-}" ]]; then
        OMFP_WEB_BUNDLE=$(mktemp -d)
        trap 'rm -rf "$OMFP_WEB_BUNDLE"' EXIT
        export OMFP_WEB_BUNDLE
        {{ quote(just_executable()) }} --justfile {{ quote(justfile()) }} build-web "$OMFP_WEB_BUNDLE"
    fi
    {{ command }}

# Mutation testing of one source (TST-005) with ui/packages/devtools/src/mutate.ts, e.g.
# `just mutants packages/core/src/reducer.ts packages/core/test`: the source, then its tests (paths relative to ui/)
mutants file *tests: ui-install
    cd ui && bun packages/devtools/src/mutate.ts --file {{ quote(file) }} --test {{ tests }}

# spec: TST-121 — mutation gate (ui/packages/devtools/src/mutate-gate.ts): the reducer, rpc, the event log, the
# registry, the supervisor, approvals, files and the job scheduler; every mutant of each listed source runs its tests, a
# source fails under its minimum score (killed or timed out over all), the report goes to target/mutants.txt
mutants-gate: (mutants-gate-run "1/1" "target/mutants.txt")

# The `i`-th of `n` disjoint shares of the mutation gate's sources (TST-121), balanced by their run times (CI runs each
# in a job of its own), the report in target/mutants-<i>-of-<n>.txt
mutants-gate-shard i n: (mutants-gate-run (i + "/" + n) ("target/mutants-" + i + "-of-" + n + ".txt"))

# The shard `shard` (`i/n`) of the mutation gate, its report into `report`
[private]
mutants-gate-run shard report: ui-install
    #!/usr/bin/env bash
    set -euo pipefail
    mkdir -p target
    cd ui && bun packages/devtools/src/mutate-gate.ts --shard {{ quote(shard) }} | tee ../{{ quote(report) }}
    exit "${PIPESTATUS[0]}"

# Release web bundle of the TypeScript UI (`bun run build` in ui/packages/app, see its build.ts) into
# ui/packages/app/dist, which the daemon serves with `--web`, or into the absolute path `out`
build-web out="": ui-install
    cd ui && OMFP_WEB_OUT={{ quote(out) }} bun run build

# Release bundle of the project website, sharing @omfp/kit with the app, with the documentation site (Astro
# Starlight, ui/packages/docs; its agents' pages generated from what the daemon serves at omfp://docs) under `docs/`,
# into ui/packages/site/dist or the absolute path `out`
build-site out="": ui-install
    cd ui && OMFP_SITE_OUT={{ quote(out) }} bun run build:site

# Try omfp-next: the release web bundle, rebuilt into target/omfp-next-web on every run (the current omfp's
# ui/packages/app/dist stays as it is), on the TypeScript daemon with its own places (~/.local/share/omfp-next,
# ~/.omfp-next, port 7414); it prints the UI's URL with its token. Arguments go to the daemon as given (a leading `--`
# is dropped), e.g. `just serve-next --listen 127.0.0.1:7415`
[positional-arguments]
serve-next *args: ui-install
    #!/usr/bin/env bash
    set -euo pipefail
    [[ ${1-} == -- ]] && shift
    web="$PWD/target/omfp-next-web"
    rm -rf "$web"
    (cd ui && OMFP_WEB_OUT="$web" bun run build)
    cd ui && exec bun packages/daemon/src/main.ts --web "$web" "$@"

# Try the desktop app (M7): one more window on the local TypeScript daemon (~/.local/share/omfp-next, port 7414),
# started in the background from the sources with the release web bundle when none answers; arguments go to `omfp
# desktop`, e.g. `just desktop --connect https://host` (then no local daemon)
desktop *args: build-web
    #!/usr/bin/env bash
    set -euo pipefail
    case " {{ args }} " in
        *" --connect"*) daemon=() ;;
        *) daemon=(-- --web "$PWD/ui/packages/app/dist") ;;
    esac
    export OMFP_DAEMON_BIN="$PWD/ui/packages/daemon/src/main.ts"
    cargo run --release -p omfp --features desktop -- desktop {{ args }} "${daemon[@]}"

# The logo (UI-220, UI-222) from the bundled Commit Mono Bold (docs/brand/generate.py, fontTools from nixpkgs):
# docs/brand/*.svg, the kit's outlines and the desktop icon's HTML, then the PNG images rendered headlessly: the desktop
# icon (512 px RGBA, which Tauri needs), the same mark at 192 px for the web app manifest (UI-425) and the web
# bundle's 32 px favicon fallback
brand:
    nix shell --impure --expr 'with import <nixpkgs> {}; python3.withPackages (p: [p.fonttools p.brotli])' \
        -c python3 docs/brand/generate.py
    "${CHROME_BIN:?run inside the dev shell (nix develop)}" --headless=new --hide-scrollbars --window-size=512,512 \
        --default-background-color=00000000 --screenshot=crates/omfp/icons/icon.png crates/omfp/icons/icon.html
    "$CHROME_BIN" --headless=new --hide-scrollbars --window-size=192,192 --default-background-color=00000000 \
        --screenshot=docs/brand/app-icon-192.png crates/omfp/icons/icon.html
    "$CHROME_BIN" --headless=new --hide-scrollbars --window-size=32,32 --default-background-color=00000000 \
        --screenshot=docs/brand/icon-32.png docs/brand/icon.svg

# Formatting and lints: TypeScript (Biome format + lint, then `tsc` in strict mode), the desktop shell (rustfmt, clippy
# with and without its `desktop` feature)
lint: ui-install
    cd ui && biome ci .
    cd ui && bun run check
    cargo fmt --all --check
    cargo clippy -p omfp --all-targets -- -D warnings
    cargo clippy -p omfp --features desktop --all-targets -- -D warnings

# spec: TST-040 — requirement traceability of docs/specs-next (ui/packages/devtools/src/spec-trace.ts)
spec-trace: ui-install
    cd ui && bun packages/devtools/src/spec-trace.ts --specs docs/specs-next

# Dependency licenses, advisories and sources of the desktop shell
deny:
    cargo deny check

# spec: TST-070, TST-071, TST-072, TST-073, TST-075, TST-076, TST-092, TST-112, TST-118, ENV-042, ENV-060 — the
# GitHub workflow (.github/workflows/ci.yml) passes actionlint and runs what `just ci` runs, in the dev shell, with its
# caches, a web bundle per test job, the runner's disk pooled for Nix, a macOS job and one stable required aggregate; the
# release workflow (release.yml) builds the packages in the dev shell and writes only from its tag-only job
# (.github/check-workflow.ts, its tests beside it)
check-workflow: ui-install
    bun .github/check-workflow.ts {{ quote(just_executable()) }}
    JUST={{ quote(just_executable()) }} bun test ./.github

# spec: ENV-068, ENV-069, ENV-066, ENV-067 — the Nix packages: `omfp` (the desktop shell, the TypeScript daemon
# `omfp-daemon` and the web bundle; on macOS also `Applications/omfp.app`; on Linux the systemd user unit) and
# `omfp-headless` (the daemon and the web bundle), and the unit the home-manager module asks for
package:
    nix build --no-link .#omfp .#omfp-headless \
        ".#checks.$(nix eval --impure --raw --expr builtins.currentSystem).home-manager-module"

# The Linux x86_64 download without Nix (the release workflow, ENV-060): the TypeScript daemon as a single executable,
# the desktop shell and the web bundle as `omfp-<version>-linux-x86_64.tar.gz` in `out`
package-linux out="dist":
    contrib/release/package-linux.sh {{ quote(out) }}

# The macOS arm64 download without Nix (ENV-060): `omfp.app` with the TypeScript daemon and the web bundle, ad-hoc or
# Developer ID signed (and notarized), as `omfp-<version>-macos-arm64.dmg` and `.zip` in `out`
package-macos out="dist":
    contrib/release/package-macos.sh {{ quote(out) }}

# The Linux desktop download without Nix (ENV-060): the Flatpak with the window, the TypeScript daemon and the web
# bundle, as `omfp-<version>-linux-x86_64.flatpak` in `out`
package-flatpak out="dist":
    contrib/release/package-flatpak.sh {{ quote(out) }}

# Static checks: formatting and lints, traceability, the shell's dependencies, the CI workflow
check: lint spec-trace deny check-workflow

# The recipes `just ci` runs, in order; CI runs each as a job (.github/workflows/ci.yml, `just check-workflow`). The
# coverage gates (`cov`) run inside `test-ts`, on its reports.
ci_recipes := "check test-ts test-contract test-e2e test-desktop package mutants-gate"

# spec: TST-113 — everything a change must pass: the recipes of `ci_recipes` in one run, with one web bundle for
# test-e2e and test-desktop (TST-074)
ci: (with-web-bundle quote(just_executable()) + " --justfile " + quote(justfile()) + " " + ci_recipes)
