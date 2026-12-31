# 06 — Testing strategy (TDD)

AI-assisted updates to swarm testing by OpenAI Codex (GPT-6). Reasoning effort unavailable.

Test-driven development stays the default way of working (D-38): every requirement has an ID, and code exists because
a test citing that ID asked for it. All tests are `bun test` files; no Rust is involved.

## Process

The process of the Rust-era specs holds: pick a requirement, red, green, refactor.
Its rules, which no test can check, hold too: behavior changes come with tests written first (TST-001); tests assert
observable behavior (TST-002); tests are deterministic and isolated: no sleeps (wait on conditions with timeouts), no
network beyond loopback, no real model calls, temporary directories only, port 0 for servers (TST-003); mutation
testing measures test strength and line coverage is only a floor (TST-005).

## Layers

| Layer | What | Tools |
| --- | --- | --- |
| L0 | Pure modules: the reducer on pi events, view models, protocol decoding, the dev tools | `bun test` |
| L1 | Kernel and hosts with fake hosts and pi's faux provider (pi-ai `fauxProvider`, in process, no network) | `bun test` |
| L2 | The real daemon: WebSocket, SQLite file, workers | `bun test` |
| L3 | Contract tests of the pinned pi: a real pi session against the fake LLM over loopback HTTP | `bun test` |
| L4 | The TypeScript UI in happy-dom | `bun test` with `ui/test/dom.ts` |
| L5 | Journeys in headless Chromium through chromedriver (`ui/packages/e2e`) | `bun test` |
| — | The desktop shell (Electron): window and tray tests on Xvfb (`ui/packages/desktop/test/window`) | `bun test` |

| ID | Requirement |
| --- | --- |
| TST-030 | Transport suite: the client's WebSocket transport MUST pass hello, auth failure, subscribe/snapshot, replay and reconnect tests under `bun test` against a real daemon: the TypeScript daemon with fake hosts (`ui/packages/daemon/test/support/transport-daemon.ts`, which prints `<websocket url> <token>`), started by `just test-ts`. |
| TST-033 | The desktop shell has window tests: `omfp desktop` with `OMFP_SMOKE=1` on Xvfb (Electron, X11 forced, never the user's display or session bus) starts a daemon of its own as a child on a random port, which stops with the window, waits until the shell is connected and shows its view (or the welcome), prints `OMFP_SMOKE_READY <state>`, closes the window and exits 0, or exits 1 after 60 s; `OMFP_SMOKE=local` uses the local daemon, found on its address or started in the background, and a second window reuses it. |
| TST-061 | The daemon's tray icon has an integration test (`ui/packages/desktop/test/window/tray.test.ts`, `just test-desktop`, on Xvfb): `omfp daemon --tray` runs the TypeScript daemon on a private session bus (`dbus-daemon`, never the user's) with a stub `org.kde.StatusNotifierWatcher`; the test checks the registration (the item's name and pid), the item's properties (`Status`, `Title`, `IconPixmap`, `ToolTip`, `Menu`), the menu read with dbusmenu `GetLayout`, that a thread created over the protocol reaches the tooltip and the menu, and that `Event(<Quit>, "clicked")` stops the daemon cleanly (exit 0, its port closed). Three more runs check the single log line and the late registration without a watcher, a session bus that closes and comes back, and a daemon without a session bus. Every window test (TST-033) runs with a session bus address that does not exist unless the test starts its own. |
| TST-090 | On macOS the window tests of TST-033 run without a virtual display, on the logged-in user's GUI session, with a 180 s deadline; a macOS-only run checks `RTCPeerConnection`, `navigator.mediaDevices`, the window's `Notification` permission `granted` and the data directory's `webview/store-id`; the settings portal tests are Linux only. |
| TST-113 | `just ci` MUST do each expensive step once: it runs the recipes of `ci_recipes` in one `just` run (each dependency once), so `test-e2e` and `test-desktop` serve one release bundle built into a temporary directory (TST-074); every TypeScript test runs once, with coverage, in `test-ts`. Journeys take screenshots only into `OMFP_SCREENSHOT_DIR`, which `just test-e2e` sets to a new `/tmp/omfp-shots-XXXXXX` per run unless given. |
| TST-074 | `just test-e2e` and `just test-desktop` MUST serve a web bundle no other process writes: `OMFP_WEB_BUNDLE` when set, else a release bundle built into a temporary directory (`build-web <out>`), never `ui/packages/app/dist`. |
| TST-010 | `@omfp/core`'s reducer MUST have example tests for every event kind it handles, plus property tests. |
| TST-011 | Property tests MUST check at least: (a) rebuilding an assistant message from its `message_update` deltas equals the `message_end` content for any generated message; (b) snapshot → serialize → deserialize → apply remaining events equals applying all events (PRT-021); (c) queue chips always equal the last `queue_update`. |
| TST-032 | HTML snapshots of the TypeScript component tests MUST be normalized (generated ids and timestamps stripped) so they only change when markup really changes. |
| TST-109 | An L0 test (`ui/packages/app/test/kit-forks.test.ts`) MUST fail when an app source file writes a class only a kit component of UI-440 writes (its base class or a `__part` of it), which is how a copy of the component's markup shows. |

## Fake LLM

An OpenAI-compatible server for contract tests (`ui/packages/daemon/test/fake-llm/server.ts`), bound to 127.0.0.1 on
port 0. A test registers it on pi's model runtime as an `openai-completions` provider, so pi's real provider code
streams from it.

- `GET /v1/models` lists the scripted model; `POST /v1/chat/completions` answers the next step of the script, as SSE
  chunks when the request streams (text in small deltas, tool-call arguments in fragments, finish reason, usage,
  `[DONE]`) or as one `chat.completion`.
- A step may match the last user message (`when.lastUserContains`); `anyOrder` steps may answer a matching request
  while earlier steps wait; a `gated` step holds its reply until the test releases it, optionally with another reply,
  which keeps the agent busy deterministically.
- Every request is recorded (also at `GET /__requests`); an unexpected request answers 500 and is listed in
  `failures()`.

The contract tests (`ui/packages/daemon/test/contract/`) pin pi's event shapes for the pinned SDK the way omp's
contract tests pinned omp's frames: a pi upgrade that changes the order or shape of the events a prompt with a tool
call produces fails there first.

| ID | Requirement |
| --- | --- |
| TST-020 | The fake LLM itself is developed test-first: its own tests check SSE framing, tool-call chunking and request recording. |

## Traceability

| ID | Requirement |
| --- | --- |
| TST-040 | The spec-trace (`bun packages/devtools/src/spec-trace.ts` in `ui/`) MUST list every requirement ID defined in the documents of `docs/specs` (the first cell of a table row, with a requirement prefix: `ARC`, `ENV`, `DMN`, `PRT`, `UI`, `TRM`, `TST`, `AGT` or `E2E`; decisions `D-`, spikes `S-` and milestones are no requirements) and the sources citing it (`spec: <ID>` in a comment of a TypeScript source, never in a string literal, or in the justfile; `node_modules/`, `dist/` and hidden directories but `.github/` are skipped), and fail on every requirement nothing cites, on every ID cited but defined in no spec and on a retired ID defined or cited. |
| TST-114 | A citation MUST be directly above a Bun test selected by blocking CI, or on a justfile recipe that `just ci` runs. Spec-trace lists non-counting citations under `not run:`, including skipped or todo tests and comments not attached to any test or recipe. A requirement cited only there fails. |
| TST-130 | Sources name only rows that exist: the spec-trace MUST fail on a requirement ID named anywhere in a file under a `src/` folder (comments, method descriptions and other strings, test files apart) that no spec defines or that the README lists as retired, so that a pointer to a gone row is fixed with the change that removed it. |
| TST-122 | The spec-trace MUST fail on a requirement ID that more than one table row of `docs/specs` defines (in one document or in several), naming each row's document and line: an ID means one behavior. |
| TST-123 | A conditionally skipped test MUST NOT count unless its citation declares a `spec-platform` and the test and its enclosing suites provably run on that platform in blocking CI. An advisory run does not count. A test inside an unconditionally skipped suite never counts. |

## Gates

Line coverage: `bun test --coverage --coverage-reporter=lcov --coverage-dir=<dir> <tests>`, then
`bun packages/devtools/src/coverage-gate.ts <dir>/lcov.info <folder>=<min%>…` prints the share of lines covered under
each folder and fails under its floor. Bun reports only the files the tests load, so a module no test imports is not
counted.

Mutation testing: `bun packages/devtools/src/mutate.ts --file <source> --test <test file>…` (`just mutants`) mutates
the operators of one source (equality, comparison, logical, arithmetic, `!`, `true`/`false`, `++`/`--`), runs
`bun test` once per mutant in a throwaway copy of `ui/` where the mutant replaces the file (the repository is never
written, and workers the tests start load the mutant too), and fails on a mutant the tests let survive.

| ID | Requirement |
| --- | --- |
| TST-133 | The host supervisor's restart budget MUST be tested by generated histories of calls, crashes, stops and passing time on real workers, compared after every command with a model that only counts the restarts within the window; a failure MUST name its seed and the history that led to it. |
| TST-120 | `just test-ts` MUST run every TypeScript test once with coverage and gate the lines covered (`just cov`, summary in `target/bun-coverage/gate.txt`): ≥ 96% for the reducer (`packages/core/src`), ≥ 94% for the view models (`packages/app/src/vm`), ≥ 91% for the client (`packages/client/src`), ≥ 86% for the dev tools (`packages/devtools/src`), ≥ 83% for the daemon (`packages/daemon/src`); a folder no covered file lies under fails. |
| TST-121 | `just mutants-gate` MUST mutate the reducer, the kernel–host RPC, the event log, the method registry, the host supervisor, approvals (thread host and kernel sides), the workspace files (`files.ts`, `select.ts`) and the job scheduler (`cron.ts`, `clock.ts`, `declared.ts`) against their tests and fail when a module's share of killed mutants (a timeout counts as killed) falls under its floor (`packages/devtools/src/mutate-gate.ts`, report in `target/mutants.txt`); floors only go up, to 100% (no surviving mutant). `just mutants-gate-shard <i> <n>` MUST run the same gate on the `i`-th of `n` disjoint shares of those modules, which together are all of them, balanced by each module's run time in CI (report in `target/mutants-<i>-of-<n>.txt`); CI runs the gate as the `mutants` job's matrix of shards `1` to `n`, every shard to its end (`fail-fast: false`). |
| TST-134 | Before any mutant of a module runs, the mutation tester MUST run the module's unmutated tests once in each of its jobs, all at once, and give no outcomes when one of those runs fails, which fails the module in the gate: tests that fail under the load the mutants run in would count as a kill of every mutant. A mutant's time limit comes from the slowest of those runs. |
| TST-135 | A mutant's run MUST end at its first failing test (`bun test --bail`): a mutant that one test fails and another would wait on is killed, not timed out. The gate's report MUST give, for each module, the mutants a failing test killed, those whose run was stopped at its time limit and the survivors apart. |
| TST-136 | The mutation gate MUST exercise swarm scheduling and control decisions. Each module has a 100% floor. Any surviving change fails its shard. Report timeouts separately as in TST-135. |
| TST-137 | The mutation commands MUST reject invalid job counts, time limits and shard coordinates before running any test or reporting a score. A job count must be a positive safe integer. Time limits must fit the timer, with zero selecting the automatic limit. A completed run MUST have one outcome per mutant. |
| TST-138 | Keep the chosen tests and thresholds fixed from admission to the final score. A gate MAY run a focused test first. Every clean job MUST pass both that test and the unchanged full selection. A mutant can survive only by passing both under one time limit. A failure in the first test ends that mutant's run. |
| TST-139 | A Pi thread test sandbox MUST discover user skills in its temporary home and restore the caller’s home on disposal. The developer’s installed skills MUST NOT affect the expected commands. |
| TST-140 | The mutation gate MUST exercise native tool approvals, including ACP option selection, supervised refusals and unattended decisions. Any surviving change fails its shard. Report timeouts separately as in TST-135. |

## Continuous integration

GitHub Actions (`.github/workflows/ci.yml`) runs each recipe of `just ci` as its own job through `nix develop -c just
<recipe>`, so a job fails exactly where the same recipe fails locally.

| ID | Requirement |
| --- | --- |
| TST-070 | CI MUST run on pushes to `master` and on pull requests; each recipe job sets up the dev shell and runs only `nix develop -c just <recipe>`, or, for the mutation gate, one shard of a matrix of all of them (TST-121); together the jobs run every recipe `just ci` depends on and none it does not. `just check-workflow` checks this against `just --dump`. Blocking jobs and their recipe steps MUST NOT skip execution or mask failure. |
| TST-071 | The workflow and its local action MUST pass `actionlint` (in the dev shell, run by `just check-workflow`), and every action MUST be pinned by a major tag or a commit SHA, on a maintained release. |
| TST-072 | Caches: the Nix store comes from the `omfp` Cachix cache (ENV-085), filled by pushes to `master` and, on pull requests from this repository, by the `dev-shell` job alone; every job hands the dev-shell action the Cachix token. `just check-workflow` checks these rules. |
| TST-073 | The e2e and desktop jobs MUST build their own web bundle (`with-web-bundle`, TST-074) and wait for no job but `dev-shell`: no `OMFP_WEB_BUNDLE`, no artifact. |
| TST-075 | Disk: every recipe job on a Linux runner MUST pool the runner's disk into a Btrfs `/nix` with `wimpysworld/nothing-but-nix` before installing Nix, build in `/nix/build`, and keep `target/` and `CARGO_HOME` on that volume; the e2e browsers read only the dev shell's fonts (`OMFP_E2E_FONTCONFIG_FILE`). Cachix pushes each path as soon as it is built, and a failed download falls back to building (`fallback = true`). |
| TST-076 | The `dev-shell` job MUST only set up the dev shell (no recipe), and every other Linux recipe job MUST `needs:` it, so a cold Cachix cache builds the Linux dev shell once per run instead of in every job; the aggregate `required CI` job runs directly on the runner after its dependencies. The dev-shell action MUST put `CARGO_HOME` on the Nix volume (`/var/tmp/nothing-but-nix`, TST-075). `just check-workflow` checks both. |
| TST-092 | One advisory job (`macos`) MUST run `just test-desktop` and `just package` on GitHub's arm64 macOS runner on a web bundle of its own (TST-073), on pushes to `master`, on runs by hand and on pull requests labeled `ci/macos` only; `required CI` (TST-118) does not wait for it. Adding the label MUST start it (`ci-macos-label.yml` runs `ci.yml` by hand on the branch), and that run reports itself as the commit status `macOS (ci/macos)`, `pending` first and its result last. `just check-workflow` checks the job's condition, the run by hand, the status and the label workflow. |
| TST-112 | `just check-workflow` MUST check every job running a CI recipe. Each recipe needs a blocking job, and TST-073 applies to every job running `test-e2e` or `test-desktop`. An advisory-only job, conditional recipe step or failure-masking override does not satisfy the blocking requirement. |
| TST-118 | Pull requests MUST expose one aggregate job named `required CI`, the one status of CI required by `master` branch protection (next to `PR title`, TST-132). It MUST run with `always()` after `check`, `test-ts`, `test-contract`, `test-e2e`, Linux `test-desktop`, `package` and every shard of `mutants` (TST-121), and MUST fail unless every one succeeded. Its guard step MUST run and propagate failure. `just check-workflow` MUST reject a missing or weakened aggregate job, and a mutation gate missing a shard or cancelling the others when one fails. |
| TST-132 | **The pull request title**: the `PR title` check (`pr-title.yml`, required by the master ruleset next to `required CI`) MUST fail on pull requests whose title does not follow Conventional Commits (`type(scope)!: description`, with optional scope and `!`, using the local Commitizen hook's set of types), checking the title as it is when it runs (read from the API), on every pull request opened, pushed to, reopened or edited. `ci.yml` MUST NOT run on pull request edits, so editing a description never cancels or restarts CI. |
