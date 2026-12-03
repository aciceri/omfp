# AGENTS.md

Guidance for coding agents working on **omfp**, a GUI client (web + desktop) for the pi coding agent
(`@earendil-works/pi-coding-agent`). The daemon is TypeScript on Bun (`ui/packages/daemon`): a **kernel** (HTTP and
WebSocket server, method router, registries, SQLite store, supervisor) runs no agent or user code and supervises
**hosts**, Bun workers it kills and restarts in milliseconds: one per thread holding its pi session in process, one per
workspace running its `.omfp/init.ts` and live evals as cordis plugins (D-23, D-24, D-29). A workspace is any directory
with `.omfp/init.ts` (D-28). Rust is only the Tauri desktop shell (`crates/omfp`: `omfp desktop`, D-25). The UI is
TypeScript/React built and tested with Bun. Direction (D-17): agents get full access to the protocol and build widgets
in JavaScript; never design something only the human UI can reach.

## Read first

- `docs/specs-next/README.md`: index, conventions (row style, retired IDs), decisions D-23 on. It describes omfp-next;
  `docs/specs` describes the old Rust/omp omfp and stays until the cutover (D-37).
- The spec for the area you touch (`00`…`09`); `07-roadmap.md` is one line per milestone and spike.

## Ground rules

- Everything in **English**: code, comments, docs, commit messages.
- **TDD**: tests first. Every test covering a requirement has `// spec: ID[, ID…]` right above it, and every requirement
  row of `docs/specs-next` needs such a test that runs (checked by `just spec-trace`; a rule no test can check is prose,
  not a row; never put the marker plus an ID inside a string literal). A row keeps its old ID when the behavior is the
  same, a changed behavior gets a new ID, a retired ID is never reused. Deterministic and isolated tests only (TST-003):
  no sleeps (wait on conditions with timeouts), temporary directories only (never the user's), port 0, no network
  beyond loopback, no real models (pi's faux provider).
- **Conventional Commits** (checked by commitizen in the commit-msg hook). Commits are SSH-signed: if signing fails,
  stop and tell the user, never disable it.
- Prefer rebasing PR branches onto the latest `origin/master` rather than merging `master` into them. Keep rewritten
  commits signed; update a published branch with `git push --force-with-lease`, never plain `--force`, and wait for CI
  on the rebased head before merging the PR.
- Prefer `git absorb` for follow-up fixes to a PR's existing changes, then autosquash the fixups, rather than leaving
  separate correction commits. Keep unrelated changes in their own commits and preserve signatures when rewriting.
- Keep docs in sync: when behavior or a decision changes, update the spec rows in the same change. Spec rows follow the
  row style in `docs/specs-next/README.md`; implementation detail goes in the module's doc comment.
- No new dependencies without a reason. No placeholder stubs; in the desktop shell no `Box::leak` and no `unwrap()` in
  non-test code where an error can be returned.
- Side by side: omfp-next keeps its own places (`~/.local/share/omfp-next`, `~/.omfp-next`,
  `~/.config/omfp-next/init.ts`, port 7414, D-36). Never touch the current omfp's data, config or running daemon.

## Commands (always inside the dev shell)

`just --list` describes every recipe. The ones you need most:

```sh
nix develop                      # or: nix develop -c sh -c '<command>'
just ci                          # everything CI runs (ci_recipes), on one web bundle
just check                       # lint, spec-trace, deny, check-workflow
just test [path]                 # fast bun tests without a daemon of their own (protocol, core, client, daemon, devtools)
just test-ts                     # every bun test in ui/, with coverage; `cov` gates the reports
just test-contract               # L3: a real pi session against the fake LLM over loopback
just test-e2e                    # L5 journeys (ui/packages/e2e): headless Chromium; shots in a new /tmp/omfp-shots-*
just test-desktop                # the Tauri window under xvfb-run (TST-033), one test at a time
just mutants-gate; just cov      # mutation and coverage gates; `just mutants-gate-shard i n` for CI's shard i of n, `just mutants <src> <tests>` for one file
just spec-trace                  # requirement traceability of docs/specs-next
just gen-bun-nix                 # ui/bun.nix from ui/bun.lock, after every JS dependency change
just serve-next; just desktop    # try omfp-next on its own places (port 7414)
just brand                       # regenerate the logo files
```

In `ui/`: `bun run check` (tsc), `biome check --write <files>`. Clippy (desktop shell) runs with `pedantic` as errors.

## Layout

Every module starts with a doc comment (a header comment in TypeScript, `//!` in Rust) saying what it does and which
requirement IDs it implements; `rg 'spec: <ID>'` finds the tests of a requirement.

| Path | What |
| --- | --- |
| `ui/packages/daemon/src/kernel` | The kernel: server, connections, method and topic registries, store, `system.hello` |
| `ui/packages/daemon/src/supervisor.ts`, `src/hosts` | Supervised workers (deadlines, heartbeats, restarts) and the thread and workspace hosts |
| `ui/packages/daemon/src/pi` | The pi session of a thread: adapter, models, faux provider, thread features |
| `ui/packages/daemon/src/workspace` | `init.ts` loading (rewrites `@omfp/…` and relative imports), registry, cordis services (`ctx.views`, `ctx.widgets`, `ctx.jobs`, `ctx.keys`, …), live eval |
| `ui/packages/daemon/src/features` | Kernel features: threads, workspaces, views, widgets, jobs, auth, MCP, terminals, push, agent tools (`agents/`) |
| `ui/packages/daemon/{docs,agents}` | `omfp://docs/…` pages and the bundled agent kinds of `task` |
| `ui/packages/daemon/test` | Daemon tests; `fake-llm/` the scripted OpenAI-compatible server, `contract/` the L3 tests |
| `ui/packages/{protocol,core,client}` | Protocol types, the reducer on pi events, the client (transport, session, model) |
| `ui/packages/kit` | React Aria components, tokens, themes, fonts |
| `ui/packages/app` | The web app: shell, frame, views, view models, built-in widgets (value imports only from `react`, `omfp/sdk`, `omfp/kit`, so each folder can be copied) |
| `ui/packages/devtools` | `spec-trace`, the mutator and its gate, coverage gate |
| `ui/packages/e2e` | WebDriver journeys (L5) against the in-process daemon with a scripted model |
| `ui/packages/site` | The project site |
| `ui/test/dom.ts` | happy-dom preload for the kit and app component tests |
| `crates/omfp` | The desktop shell: `omfp desktop` (Tauri) on the local TypeScript daemon |
| `docs/specs-next`, `docs/brand`, `contrib/`, `nix/` | Specs; logo; release scripts, Flatpak, systemd unit; the flake's packages |

## Version pinning

pi is pinned exactly (`@earendil-works/pi-coding-agent` 1.7.0) and cordis at `4.0.0-rc.14`, both through
`ui/bun.lock` (D-23, D-29). Facts about pi cite its `docs/` at the pinned version; when upgrading, re-check the window's
table of pi's builtin `/` commands (UI-975) and the contract tests.

## pi facts (pi 1.7.0)

- `PI_CODING_AGENT_DIR` is process-global: pi falls back to it (else `~/.pi/agent`) wherever `agentDir` is not passed
  (auth, settings, `fd`/`rg` downloads, crash log). The daemon sets it and `PI_OFFLINE=1` before any worker starts and
  passes `agentDir` everywhere; omfp's logins live in `<data>/auth.json`, never `~/.pi/agent` (D-35).
- `PI_OFFLINE=1` stops the `fd`/`rg` downloads and catalog/version network; create `ModelRuntime` with
  `refreshOnCreate: false`. Put `fd` and `rg` on `PATH`.
- Fake models: pi-ai's `fauxProvider` (`fauxAssistantMessage`, `fauxText`, `fauxToolCall`), registered with
  `registerNativeProvider`; a step may be a factory reading `context.messages`. Use `stopReason: "toolUse"` for tool
  calls. Its usage numbers are fabricated (cost 0).
- `agent_end` ends one low-level run, but retries and queued follow-ups may follow (`willRetry`); `agent_settled
  { aborted }` is the "pi will not continue on its own" signal: mark a thread idle on it.
- Every `message_update` carries the whole partial message twice (`assistantMessageEvent.partial`, `message`): forward
  only the deltas.
- The system prompt is persisted and emitted as a `system` message; `session.messages` counts it.
- Without `session.bindExtensions({ uiContext, mode })` dialogs answer the no-op context (`confirm` false, `select`
  undefined); call it even without UI, it emits `session_start` to extensions. Getters of `uiContext` are read at bind
  time.
- A second `prompt()` while streaming needs `streamingBehavior: "steer" | "followUp"`, else it rejects.
- Workers: call `serveHost` at the top of a worker module, before any top-level `await`, so the kernel's `init` and
  calls are not lost while the module still evaluates. Bun resolver plugins do not run in workers: the loader rewrites
  `init.ts` imports itself.

## Tooling gotchas

- Browsers in tests, spikes and smoke checks always run **headless** (Chromium `--headless=new`; WebKitGTK under
  `xvfb-run`), never on the user's display: a visible window can be disturbed by the mouse and changes results.
- `WebKitWebDriver`'s wheel actions fire DOM `wheel` events in WebKitGTK but scroll nothing: click the wheel buttons on
  the `xvfb-run` display with `xdotool` instead. WebKitGTK then scrolls smoothly, a few pixels per frame, and
  dispatches scroll events at the next frame.
- The desktop window is plain `cargo build`: no Tauri CLI, no JS, no IPC, no capabilities. `tauri-build` rewrites
  `crates/omfp/gen/schemas/` on every build (gitignored) and needs `crates/omfp/icons/icon.png` (RGBA). WebKitGTK has
  no `RTCPeerConnection` and keys `localStorage` by origin, port included. A page wheel handler with side effects of
  scrolling must skip `ctrlKey` (UI-283). Parallel `xvfb-run -a` can pick the same display: `just test-desktop` runs
  one test at a time.
- The web views' pages run in WebKitGTK's sandbox (UI-689), which needs unprivileged user namespaces: Ubuntu 24.04+
  (GitHub's runners included) restricts them through AppArmor, so CI's desktop job turns that off. When bubblewrap
  cannot start, WebKitGTK aborts the whole process: `omfp desktop --sandbox-probe` tries it in a child first.
- macOS: the Mac's login shell may not be POSIX, so run remote commands as `sh -s < script`; Nix there may need
  `--option builders ''`; a flake build sees git-tracked files only (`git add -A` in a scratch copy). The desktop tests
  open windows on the logged-in user's screen (from SSH too); microphone requests from an SSH session are denied
  without a dialog, so the microphone dialog is checked by hand through `omfp.app`. AppKit objects must be created and
  dropped on the main thread (`run_on_main_thread`).
- Component tests need a DOM: `bun run test` (in `ui/`) preloads `ui/test/dom.ts` (happy-dom) only for
  `packages/kit` and `packages/app`, because happy-dom replaces `WebSocket`, `fetch` and timers, which the client's
  transport suite and the daemon need from Bun. Never run the client or daemon tests with the preload.
- Never pass DOM elements to `expect(…).toEqual`/`toBe` in component tests: when it fails, Bun's diff walks React's
  whole fiber graph — gigabytes of output, then the OOM killer. Compare counts, test ids or text instead.
- TypeScript (`ui/`): one root `tsconfig.json` (strict, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`),
  type-checked by the native `tsc` (`bun run check`); no `any`. JS dependencies come from Nix (ENV-001): after
  changing `ui/package.json`/`bun.lock`, run `just gen-bun-nix` and re-enter the dev shell; `just ui-install` then
  installs offline from the shell's Bun cache.
