# omfp — Specifications

AI-assisted updates to harness decisions by OpenAI Codex (GPT-6). Reasoning effort unavailable.

The TypeScript daemon (Bun) supervises one worker per running thread. Each worker uses [Pi](https://pi.dev)
(`@earendil-works/pi-coding-agent`), Codex app-server or the Claude Agent SDK. Workspace customizations are code
in `.omfp/init.ts` (issue #396). These specs replace the Rust-era specs of omfp on the Rust daemon and omp (D-37),
which remain in git history; a row kept its old ID when the behavior stayed the same and got a new ID when it changed.

## Documents

| # | Document | Contents |
| --- | --- | --- |
| 00 | [Overview and architecture](00-overview.md) | Goals, the microkernel and its workers, packages, flows |
| 01 | [Development environment and versions](01-dev-environment.md) | Flake, Bun, pinning of pi and cordis |
| 02 | [Daemon](02-daemon.md) | Kernel, thread and workspace hosts, supervision, persistence, init files, live eval |
| 03 | [UI ↔ daemon protocol](03-protocol.md) | WebSocket, topics, methods, agent activity and v1 events, `workspace.call` |
| 04 | [UI (TypeScript)](04-ui.md) | Views, state, the shared activity reducer, tool renderers, web vs desktop |
| 05 | [Terminal](05-terminal.md) | PTY sessions as an example module |
| 06 | [Testing strategy (TDD)](06-testing.md) | Process, layers, fake models, contract tests, coverage and mutation gates |
| 07 | [Roadmap](07-roadmap.md) | Cutover milestones and spike outcomes |
| 08 | [Agent control](08-agent-control.md) | Agent tools, live eval, subagents, background jobs |
| 09 | [Visual design: Crush](09-design.md) | Unchanged design rules of the Rust-era specs as they are carried over |

## Conventions

- **MUST / SHOULD / MAY** as in RFC 2119.
- Every requirement is a table row whose first cell is its stable ID (`DMN-012`, `PRT-003`, `E2E-04`, …). Prefixes:
  `ARC` architecture, `ENV` environment, `DMN` daemon, `PRT` protocol, `UI` interface, `TRM` terminal, `TST` testing,
  `AGT` agent control, `E2E` end-to-end scenarios. Decisions (`D-01`), spikes (`S-01`) and milestones (`M9`) are no
  requirements.
- A row carried over from the Rust-era specs keeps its ID when the behavior is the same (its text may drop what was
  about omp). A changed behavior gets a new ID: the next number after the highest one the Rust-era specs used for that
  prefix, so no ID ever means two behaviors.
- Every requirement is cited by a test that runs (or a recipe `just ci` runs) through a `// spec: DMN-012[, …]`
  comment right above it (`#` in the justfile). The TypeScript spec-trace (TST-040, `just spec-trace`) checks this
  folder: it fails on a requirement nothing cites and on a citation of an ID no spec here defines. It reads `.ts`/`.tsx`
  files under `ui/` and `.github/` and the justfile, outside `node_modules/` and `dist/`; a citation counts only inside
  a comment, never inside a string literal; citations of `.skip`/`.todo` tests and of recipes `just ci` does not run
  count as none (TST-114), and so do those of tests skipped on a condition (`.skipIf`) without a
  `// spec-platform: <platform>` line naming where they always run (TST-123); an ID defined by two rows fails
  (TST-122). Sources (files under a `src/` folder, tests apart) may name requirements anywhere, in
  comments or method descriptions, but only IDs a spec defines and that are not retired (TST-130). A rule no test can check (a process
  rule, a build choice) is prose outside the tables, not a row.
- A requirement whose behavior goes is deleted with its citations, not kept as a "removed" row, and its ID is never
  reused. Retired IDs: ARC-002, ARC-010, AGT-001..AGT-004, AGT-006, AGT-008, AGT-023, AGT-064, AGT-065, AGT-074,
  DMN-024..DMN-026 and DMN-382..DMN-384 (repository management and git status, gone with D-05/D-11), DMN-064,
  DMN-088 (`.omfp/views.json` written into every workspace, gone with D-28),
  DMN-186, DMN-385, DMN-913, DMN-941, DMN-942, DMN-1140..DMN-1146, PRT-136, PRT-137, UI-505, UI-506, UI-1040,
  UI-1041 (importing logins, workspaces and settings from standalone pi or the old omfp), AGT-053 and PRT-094 (MCP
  clients' calls in the activity log: the log moved to `@omfp/flavor` and hears thread agents only), E2E-07, ENV-012, PRT-083,
  PRT-084, PRT-096, TRM-001..TRM-007, TRM-010..TRM-012, TRM-020..TRM-022, UI-103, UI-104, UI-213, UI-233, UI-268,
  UI-269, UI-318, UI-340, UI-484, UI-493, UI-527, UI-528, UI-913 (omp's `/compact` modes; pi compacts one way),
  AGT-082, AGT-322, AGT-323, AGT-348, AGT-349 and PRT-371 (agent tools and agent-only methods merged into the
  protocol methods agents call with `omfp_call`), DMN-1063 (the `config.toml` file, gone with D-39), AGT-381,
  AGT-386, AGT-390..AGT-394, PRT-055, PRT-390, PRT-392..PRT-394, DMN-1040, DMN-1189, UI-081, UI-490..UI-492 (subagents
  as child pi sessions in their thread's worker, gone with child threads), UI-860..UI-863 (the transcript's minimap,
  replaced by the flavor's rail of the user's messages), UI-870..UI-873 (the built-in
  `omfp:browser` widget reading omp's browser calls, replaced by the `@omfp/browser` plugin), DMN-110, DMN-948,
  PRT-050, PRT-052, PRT-053 and UI-189 (live voice's protocol methods, thread events, levels and daemon-side audio,
  gone with live voice moving to the flavor's `live` part), UI-979 (a refused message other than a `/` command stayed
  quiet; now every refusal says why), DMN-934, DMN-1205 and DMN-1073 (the side-by-side default places and port,
  restated on omfp's with D-40), DMN-1092 (a session's server reported `configured` while it connected and after its
  connection closed; now `connecting` and `failed`). DMN-978, UI-107 and UI-430 (live widgets gone with a daemon restart, and
  `:view-reset` setting the default manifest: live changes now survive a restart and the reset drops them), DMN-1231..DMN-1235
  and UI-1079 (live voice's direct mode: Codex refuses its turn detection and `response.create`), UI-350 (a view's
  origin `views_json`, now `manifest`), UI-101 (views listed in id order; now in the manifest's order), DMN-983 and
  UI-353 (`windows.check_widget` reached only the widgets of a window's workspace; now the user's too, from windows
  without a workspace), PRT-110..PRT-112 and PRT-114 (older rows of the MCP methods and a server's states, written
  again beside them), PRT-134, UI-349, UI-212 and UI-102 (a held-back restart's reasons, a workspace keymap's error and
  the daemon's manifest error: fields the daemon never sent, removed from the protocol), DMN-1302 (`omfp call`'s
  daemon and token, now also read from the environment), ENV-060
  and ENV-070 (the release workflow and its macOS-only install line, restated with the AppImage and a Linux
  `install.sh` in new rows), AGT-402 (the todo reminder also came while the agent's subagents ran), AGT-341 (every
  top-level folder's `AGENTS.md` loaded by default; now only the workspace's, the agent reading a folder's own before
  working there), UI-911 and UI-1074 (pi's estimated token counts shown as exact ones), DMN-089 (a relative path the
  workspace folder lacked looked up in its top-level git working trees), DMN-092 (file search limited Git inventory to
  the workspace and top-level folders), DMN-1442 (file repository names preferred top-level links), and DMN-1222
  (short GitHub URIs inferred a repository from top-level folders). DMN-021, DMN-255, DMN-311, DMN-1443,
  DMN-1444 and PRT-195 were the Git-specific file and completion contracts; DMN-1446 and UI-1254 used a core
  method for Git roots. UI-114, UI-553 and UI-704 compared to Git HEAD rather than a provider's base.
  DMN-1276 (one-time import of MCP sign-ins), PRT-352 (job declaration migration stubs), PRT-056 and UI-082
  (omp's session goal; the todo list remains), and UI-918 and UI-919 (omp's specialized `lsp` card) are
  retired. AGT-468 (the limited set of subagent effort levels) is retired. UI-423 and UI-693 are replaced by the composer requirements for phone actions, placeholders and
  activity previews. DMN-1606, DMN-1611, DMN-1632 and DMN-1642..DMN-1644 applied to the Claude voice mode without
  the router and are retired. DMN-1340, DMN-1341 and DMN-1420 were the MCP status, probe and reconnect rules for legacy
  initialization; their replacements also cover stateless discovery. UI-384 required a separate login cancellation
  call from the paste dialog; its replacement cancels through the scoped answer only. DMN-220 and
  PRT-129 logged in with OAuth only; their replacements also ask for API keys. DMN-1603, DMN-1608..DMN-1610,
  DMN-1612, DMN-1616..DMN-1617, DMN-1619..DMN-1621, DMN-1625..DMN-1630, DMN-1633..DMN-1641,
  DMN-1645..DMN-1649, UI-1300..UI-1302 and UI-1306..UI-1314 belonged to the removed Claude voice backend.
  UI-534 was the Codex panel's last-line-only view, replaced by its scrollable transcript. DMN-1698 and DMN-1702
  blocked all retired built-in choices, before same-family successors were supported. DMN-1712 always started new
  threads on Claude Opus 5.6. TST-131 checked the pull request
  title inside `required CI`, rerun on every edit; a `PR title` check of its own replaces it. ENV-034 named the
  cache's own key alone as trusted; its replacement names the key of the cache's upstream too. The spec-trace fails on
  a retired ID defined or cited. UI-1065 called the child read-only without distinguishing prompts from file access.
  UI-1270 attached image files only; its replacement takes any file.
  UI-1860..UI-1862 only folded status-only successes into the activity strip, leaving bare status-only failures as full
  cards.
- One observable behavior per row: ideally ≤300 characters, never over 600. A row states what a user, window, agent,
  widget or script can observe (UI, protocol shapes and errors, files, CLI flags, config keys, user-facing strings,
  limits) and may name public API. It leaves out source paths and internal identifiers (code doc comments hold them),
  history (versions it changed in, issue/PR numbers, milestone or QA prefixes), rationale beyond one short "so that",
  test instructions and facts about pi it merely restates.
- Facts about pi cite its upstream documentation at the pinned version (the `docs/` of
  `@earendil-works/pi-coding-agent` in `ui/bun.lock`).
- Docs, plans, code, comments and commit messages are in English.

## Decision log

New decisions continue the numbering of the Rust-era specs (D-23 on). Each replaces the old decisions it names; those
not named below and not listed as carried over are gone with omp: D-02 (already superseded by D-18), D-05 (its rule
survives in D-28), D-06 (no omp session to hand over), D-14 (pi is a library, D-23) and D-22 (MCP calls through omp's
credential store, to be restated on D-35).

| ID | Decision | Rationale | Rejected alternatives |
| --- | --- | --- | --- |
| D-23 | **One supervised worker per running thread** (replaces D-01, D-07, D-14). Pi remains the default. Its adapter runs the pinned SDK (1.11.0) in the worker with its own session directory and explicit environment (DMN-1274). A native thread uses Codex app-server or the Claude Agent SDK with the selected local profile. Keep the chosen harness and session on resume. The daemon can start without Pi. | A stuck worker affects one thread. Harnesses keep their own tools, approval semantics and session formats. Installed operations control which actions a window can offer. | Impose Pi's queues and session tree on every agent, copy transcripts between accounts or run sessions on the main thread |
| D-24 | **Microkernel with supervised workers**: the kernel (main thread: HTTP/WebSocket server, method router, registries, store, supervisor) never runs agent, eval or `init.ts` code and does only bounded work. Thread and workspace hosts are workers; every kernel→host call has a deadline and hosts answer a heartbeat; a late call fails, and its host is restarted only when it then misses a ping too. A host that misses a ping (its event loop is stuck), or crashes, is terminated and restarted in milliseconds, its in-flight calls fail with a clear error, and a restart is a replay (`init.ts` runs again, the session reopens its file) | Erlang/OTP "let it crash": a `while(true)` in an eval or a plugin costs one worker, never the windows or the other threads; a slow model request does not cost the turn running beside it | Plugins and evals on the kernel's thread (no isolation); `node:vm` timeouts alone (synchronous code only); a child process per host (kept as the fallback if per-worker heap limits are needed); restarting a host on any late call (a slow title request killed the agent's turn) |
| D-25 | **TypeScript everywhere, Electron for the desktop** (replaces D-15 and the "daemon stays in Rust" part of D-18; revised: the Tauri shell is gone): the daemon is `ui/packages/daemon` on Bun and serves the protocol and the web bundle; the `omfp` command (`omfp daemon`, `omfp desktop`, `omfp theme set`, `omfp call`) is TypeScript on Bun, and `omfp desktop` and the tray run on Electron (`ui/packages/desktop`), whose main process only starts the daemon and talks HTTP and WebSocket. Widgets' web pages are `<webview>` guests composited into omfp's page (popups with an opener are native views, frozen while covered); agents reach them over CDP through the daemon's relay, never a debugging port. The UI talks only to the daemon, over WebSocket, desktop included (D-03's rule) | One language for daemon, UI, widgets, agent code and shell; omfp's UI draws over web pages without the freeze trick; one Chromium on every platform (H.264, WebRTC, notifications, the tray) | Rust/Tauri on the system WebKit (a second language, native views frozen behind captures, WebKitGTK's gaps); CEF (no packaged build in nixpkgs) |
| D-26 | **One reducer for all agents** (replaces D-03, D-04). Each harness projects its own messages, tools and turn boundaries into the activity understood by `@omfp/core`. Keep the old `pi` tag for v1 wire readers and let workspace plugins opt in to version 2 | A live session and a replay produce the same view. A plugin can follow an agent without loading its SDK | Per-harness reducers that disagree about when a turn settled |
| D-27 | **SQLite through `bun:sqlite`** (replaces D-09). The daemon database holds thread bindings and swarm receipts. Each native thread stores its own event history and pending turn locally. Harnesses retain their own session files. | A cold read need not start a worker. An unfinished send remains visible across restart. | A single shared agent store requiring each SDK to adopt the same format |
| D-28 | **Workspace customization lives in `.omfp/init.ts`** (replaces D-11, and the `views.json`, `jobs.json`, `keymap.json` files and fixed widget folders): the file is optional and is not required for workspace discovery (DMN-1271). It is a cordis plugin (`apply(ctx)`) run in the workspace's worker that declares views, widgets, jobs, keys, methods and which context files reach the agent; files for windows are referenced by path (`ctx.widgets.define`, `ctx.window.load("./window.tsx")`) and served transpiled; daemon-side code is imported normally, and the loader rewrites `@omfp/…` and relative imports (with a version query) when it loads the file. The user's `~/.config/omfp/init.ts` has the same shape and loads first, as the parent plugin. Its repositories and folders are made with ordinary tools and never managed by the daemon (as D-05); a workspace's top-level folder listing (DMN-022) is not repository management | Declarations owned by code, organized as each workspace likes; a restart replays them; no repository sync to keep | Keeping the JSON files beside `init.ts` (two sources of truth); Bun resolver plugins for `@omfp/…` imports (they do not run in Workers) |
| D-29 | **cordis plugins inside the hosts**: inside every host, registrations follow cordis (pinned `4.0.0-rc.14`): a plugin is `apply(ctx)`, services live on the context and `inject` waits for them, events are typed (`emit`, `waterfall`, `serial`, `parallel`, `bail`), and every registration made through the context is an effect undone when its plugin is disposed. Approvals are a `tool/before` bail chain; the default answers nothing, so tools run (yolo) | Live redefinition without leftovers: disposing a plugin removes its methods, hooks and tools; user `init.ts` → workspace `init.ts` → evals map onto one plugin tree | A registry of our own (re-inventing reversible effects); `@cordisjs/hmr` (needs Node internals) |
| D-30 | **Live eval**. Local agents with OMFP tools can define named Cordis plugins in the workspace worker. A staged change activates together after a version check. Explicit live eval disposes the previous definition first. Plugins survive init reload but disappear on worker restart unless saved. Remote assignments have native tools only. | A working session can replace a rule or add a widget. Staging protects registered declarations. Arbitrary code still runs as the daemon user. | Execute plugins in the kernel or accept arbitrary eval over the peer protocol |
| D-31 | **Emacs-like reload**: editing `init.ts` does nothing by itself; `:reload-init` (a window command), a protocol method or an agent tool re-evaluates it, which disposes the old plugin and applies the new one with its whole import graph loaded fresh, so a reload is idempotent by construction | Half-written files never apply; one explicit step the user, a window and an agent share | Reloading on every save (applies broken intermediate states); restarting the worker (loses live evals) |
| D-32 | **Workspace methods through one protocol method**: methods a workspace defines (in `init.ts` or by eval) are called with `workspace.call { workspaceId, method, params }`; the SDK hides it (`useMethod(name)` with the widget's workspace) | The protocol stays a fixed, schema'd API while workspaces add methods freely | One protocol method per workspace method (the protocol changes at runtime) |
| D-33 | **Widgets transpiled by Bun** (replaces D-19's `oxc`): the daemon transpiles a window file and what it imports with `Bun.Transpiler` on request; otherwise as D-19: versioned URLs behind a per-start secret path, and an import map that points `react`, `omfp/sdk` and `omfp/kit` at the app bundle's own modules | The runtime already ships a TSX transpiler; no native `oxc` dependency | Keeping `oxc` (a Rust dependency in a TypeScript daemon) |
| D-34 | **Jobs declared in `init.ts`** (replaces D-21's `.omfp/jobs.json`): `ctx.jobs.define(name, …)` declares a job run by hand, on a cron schedule or kept running as a service, as a shell command, a prompt to a thread or code; the daemon schedules and supervises them, keeps runs in its store, and `jobs.start` is a transient run of no job | Jobs live with the rest of the workspace's declarations and can be code | A jobs file beside `init.ts` |
| D-35 | **omfp owns its credentials**: logins live in `<data>/pi-agent/auth.json` in pi's `AuthStorage` format, never in `~/.pi/agent`; a window logs in through pi-ai's OAuth helpers. The default model is whatever pi is configured with, else Anthropic's Claude Opus 5.6 | One place the daemon controls, shared by every session; a user's standalone pi keeps its own logins | Reading `~/.pi/agent/auth.json` (couples omfp to the user's pi setup) |
| D-37 | **One spec set, rebuilt for the TypeScript daemon**: these specs grew beside the Rust-era ones with the same files; rows keep the old ID for the same behavior and get new IDs for changed behavior; the TypeScript daemon's tests cite them, checked by a TypeScript port of spec-trace. The Rust-era specs are gone (git history keeps them) | Each carried row is a deliberate choice | Rewriting the Rust-era specs in place (they would describe neither version) |
| D-38 | **Tests without Rust** (replaces D-08's Rust fake LLM and `cargo-mutants`): TDD stays mandatory; component tests script pi's models with pi-ai's faux provider in process, contract tests run a real pi session against a scripted OpenAI-compatible server on loopback through pi's `openai-completions` provider; line coverage comes from `bun test --coverage` with per-folder floors, mutation testing from a small mutator of our own run through `bun test` | Same guarantees as today with the tools the dev shell already has, offline under Nix | StrykerJS (no Bun runner: its command runner gives the same per-mutant runs at the cost of a large dependency tree); keeping the Rust fake LLM (a Rust build for TypeScript tests) |
| D-39 | **Settings are code**: the user's `init.ts` declares the settings (`ctx.settings`) and key bindings (`ctx.keys.bind`), loaded once on its own in a user host for the daemon-wide ones and in every workspace for the per-workspace ones (`agents`), which a workspace's `.omfp/init.ts` overrides; changes from a window (`settings.set`, `:set`, `:theme`) apply at once and last until the daemon restarts or `:reload-init`, nothing written. `theme.css` stays a file: it is generated CSS, not configuration | One source of truth an agent edits like any init file, reloaded the Emacs way (D-31) | `config.toml` beside `init.ts` (two places for one thing, a TOML writer keeping comments); persisting window changes in the store (state outside code) |
| D-40 | **The TypeScript daemon is omfp** (replaces D-36, side by side until the cutover): it is the only omfp, under that one name, and takes its places: data `$XDG_DATA_HOME/omfp`, else `~/.local/share/omfp` (`--data`), workspaces root `~/.omfp` (`--home`), config folder `$XDG_CONFIG_HOME/omfp`, else `~/.config/omfp` (`--config`), default port 7420; `just serve` runs it | The Rust omfp is gone, so one name and the places the user's setup and links already use | Keeping the side-by-side name, places and port (a second name for the only version) |
| D-41 | **omfp updates itself from inside**: a release is the program's own files, staged in the data directory over an installation whose dependencies it shares. Windows load everything from the daemon, so a change to them reaches every device at once, phones included; a change to the daemon restarts it. The installation's launcher picks what runs and takes a failed release back | omfp is meant to be changed by the agents it runs, and an app store or a system rebuild must not stand between a fix and its use | An over-the-air service for the phone app (a second copy of the UI to keep in step); patching the running code in place (no way back) |
| D-42 | **A modus is a lens, not a wall**: the user's init file declares ways of working (DevOps, FinOps), each with its own views and keys. The window is in one, so a phone and a computer differ, and it is independent of the workspace. Threads, files and data are the same in all. Switching is a command in the palette and nothing more on screen | The same session often serves two kinds of work, and a phone has no room for another control | A daemon per profile (its own address, sign-in and updates, sessions apart); modi tied to workspaces; a switcher in the mode line |
| D-43 | **An installation may name its trunk** (draft): `installation.json` in the config folder names the git branch an installation belongs to, and its daemon keeps itself on it. The daemon makes a release of the branch's head whenever the head moves and moves to a newly installed version when nothing runs. `omfp evolve` makes a release of other code only as a trial that ends by itself, and every release says which commit it was made from. Nothing changes without the file | Agents land changes all day, on several machines. While landing and running are joined by steps each of them repeats by hand, the machines drift apart and nobody can say what one runs. A machine that follows its trunk needs no step, and one that was off for a week catches up by itself | Deploying from the machine that lands (a machine that is off misses it); restarting the service at every install (cuts every running chat); trusting a release's title to say where it came from |

Carried over unchanged, verbatim from the Rust-era specs (their references to omp, Rust crates and old rows describe
the Rust-era omfp; the rule each states holds for omfp):

| ID | Decision | Rationale | Rejected alternatives |
| --- | --- | --- | --- |
| D-10 | Styling with **plain CSS** and custom properties (design tokens) shared by the shell and the widget kit; TypeScript tooling is **Bun** only (bundler, test runner, package manager via `bun2nix`), no Node toolchain | Fewer moving parts in the dev shell; omp is built with Bun already | Tailwind (needs its binary and config); Node + Vite |
| D-12 | **API-first**: every capability of the UI is a daemon protocol method usable by any authorized client, agents included | Agent control (08) is an adapter, not a rewrite | UI-only features |
| D-13 | **Network exposure is the deployer's job**: the daemon listens on a configurable address and port, with the token as its only authentication; tunnels, reverse proxies and TLS are configured by whoever installs it. The browser `Origin` check accepts the daemon's own origin plus an explicit allow-list (`allowed_origins` / `--allowed-origin`, exact origins, no wildcard) for a proxy that rewrites `Host` (M9, DMN-140, PRT-070) | Keeps the daemon small; every setup (SSH, Tailscale, reverse proxy) works the same way | A built-in login system or TLS termination; wildcard origins |
| D-16 | **Many windows, one daemon** (like Zen browser windows): every `omfp desktop` opens a new window on the same local daemon, so all windows share threads and state, while each window chooses its own thread and layout. The daemon started by `omfp desktop` runs as a background process, so closing a window never stops the others. Like a browser's, the windows of a data directory run in one process, the first `omfp desktop`'s, sharing one web storage (UI-225) | Several views of the same work without duplicating threads or omp processes; one cookie jar for the web views of every window | A daemon per window (duplicate threads); the first window owning the daemon (closing it would break the others); a process per window on one web storage (each keeps its cookie jar in memory and overwrites the others', which signs sites out) |
| D-17 | **Programmable workspaces**. The user and trusted local agents can build widgets and tools in TypeScript. Ordinary Pi threads retain their default `yolo` mode. A native profile names its tools and access. A managed run requires an explicit access choice and keeps the selected accounts and limits. | A user can choose an unmodified native toolset or let the agent change the workspace. A delegated task cannot grant itself wider dispatch rights through the scheduler. | Require all harnesses to load workspace tools or automatically enroll every account |
| D-20 | **Visual style: Crush, our own** ([09](09-design.md)): monospace chrome (Commit Mono) and serif prose (IBM Plex Serif), both bundled; a small glyph vocabulary (◆ ▸ ● ╭─); gradients and colors derived only from Material 3 roles (default palette Synth, so matugen themes recolor everything); motion as the identity, switchable with `[ui] motion`; hand-written CSS on tokens (D-10), **no CSS framework** or component library styles | Picked by the user from a design lab of several directions; reads like the terminal tools omfp sits beside while keeping long text comfortable; deriving from M3 roles keeps any theme coherent | Other lab directions (Paper, Terminal, Workbench); Tailwind or a styled component library (D-10); system fonts only (look varies per machine) |
