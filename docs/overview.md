# Using omfp

How to install, run and configure omfp, a browser and desktop app for the [pi](https://pi.dev) coding agent. What it
is and why: [README](../README.md); how it is built: [docs/specs-next](specs-next/README.md).

The daemon is TypeScript on Bun and runs pi in process, one supervised worker per thread; the desktop window is a
small Tauri shell on that daemon. This version (omfp-next) runs **side by side** with the earlier omfp on the Rust
daemon and omp: it keeps its own places and never touches the earlier one's.

| What | omfp-next | Option |
| --- | --- | --- |
| Data (threads, store, logins, token) | `~/.local/share/omfp-next` | `--data <dir>` |
| Workspaces root | `~/.omfp-next` | `--home <dir>` |
| Config folder (`config.toml`, `theme.css`, `init.ts`) | `~/.config/omfp-next` | `--config <dir>` |
| Address | `127.0.0.1:7414` | `--listen <host:port>` |

## Run

From a checkout, inside the Nix dev shell:

```sh
nix develop
just serve-next    # build the web UI and run the daemon on its own places; open the printed URL
just desktop       # the desktop window on the local daemon (started in the background if none answers)
```

Or without a checkout: `nix run github:aciceri/omfp -- desktop`. `just serve-next` passes its arguments to the
daemon, e.g. `just serve-next --listen 127.0.0.1:7415`. `just --list` shows the other recipes (tests, lints);
[AGENTS.md](../AGENTS.md) is the contributor guide.

## Logging in

pi needs a model it can use: a provider it is logged in to, or an API key. omfp keeps its own logins, in pi's format,
in `<data>/pi-agent/auth.json`, shared by every thread and window; it never reads or writes standalone pi's
`~/.pi/agent` except to copy logins when you ask.

- `:login` opens the provider picker (`:login anthropic` skips it); finish in the browser, or paste the code the
  provider's page shows. `:logout <provider>` removes omfp's stored credentials of that provider.
- **Already using pi?** The welcome offers *Use my pi logins*, and `:import-logins` does the same at any time: it copies
  the provider logins of `~/.pi/agent/auth.json` into omfp's file. A browser (OAuth) login then lives in both apps: a
  provider that rotates refresh tokens may sign one of them out later, and you log in there again.
- An API key in the daemon's environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, …) works too.

New threads use Anthropic's Claude Opus 5.5 unless the daemon gets `--model <provider/id>`; each thread's header
switches its model.

## Workspaces and init files

Every visible directory in the workspaces root is a workspace (plus each `--workspace <dir>`); `Space w` makes a new
one from the window. Its threads run in that directory. What the workspace looks like and does is code: its **init
file** `.omfp/init.ts`, a TypeScript module the daemon runs in the workspace's own worker. It declares views, widgets,
keys, jobs, methods for widgets and what the agents read:

```ts
// <workspace>/.omfp/init.ts
import type { Context } from "@omfp/daemon/workspace";

export default function apply(ctx: Context) {
  ctx.widgets.define("tests", "./widgets/tests/index.tsx");
  ctx.views.define("review", { title: "Review", layout: ["row", {}, ["tabs", { id: "main" }, "omfp:chat"], "tests"] });
  ctx.keys.bind("spc g r", "view.switch", "review");
  ctx.jobs.define("nightly", { schedule: "0 2 * * *", prompt: { text: "Summarize yesterday's commits." } });
}
```

Without an init file, or while it declares no view, the window shows the default view. Your own init file,
`~/.config/omfp-next/init.ts`, has the same shape and loads in every workspace before the workspace's own.

**Editing an init file does nothing by itself**, as in Emacs: `:reload-init` evaluates the current workspace's init
files again (`:reload-init all` every workspace's), undoing everything the previous run declared first, so reloading
twice is the same as once. A failing file shows its error and declares nothing. Agents edit init files and reload them
the same way; the full reference is `omfp://docs/widgets`, which every agent can read (ask yours).

**Coming from the earlier omfp:** `:import-workspace <folder>` makes a new workspace from an old workspace folder:
links to its repositories and other top-level entries, and an `.omfp/init.ts` generated from its `views.json`,
`keymap.json`, `jobs.json`, widgets and window `init.ts` (scheduled jobs and services start disabled, since the old
daemon still runs them). `:import-settings` copies the old `[ui]` and `[keymap]` settings and `theme.css` where
omfp-next has none. Both only read the old files.

## MCP servers

A workspace's MCP servers come from its `.pi/mcp.json` (pi's project file), its `mcp.json`, its `.mcp.json` (Claude
Code's) and the servers its init files declare (`ctx.mcp.define`), then `<data>/pi-agent/mcp.json` for every
workspace; the first source naming a server wins. Widgets call a workspace's servers through the daemon (`useMcp`,
`useMcpTool`), with no thread running; the daemon keeps their OAuth logins in `<data>/pi-agent/mcp-auth.json`.
`omfp:mcp` shows the servers and what a thread's session made of them.

## Install

**With Nix** (Linux, macOS on Apple silicon): `nix profile install github:aciceri/omfp` (or `nix run
github:aciceri/omfp -- desktop`). It brings the pinned pi with it.

`nix build .#omfp` (or the flake's `packages.<system>.omfp` in your configuration) builds `bin/omfp` with the desktop
window, the TypeScript daemon and the web UI, on `x86_64-linux`, `aarch64-linux` and `aarch64-darwin`;
`.#omfp-headless` is the daemon and the web UI alone, for servers. On macOS the package also holds
`Applications/omfp.app`: in `environment.systemPackages` of nix-darwin it shows up in `/Applications/Nix Apps`, in
`home.packages` of home-manager in `~/Applications/Home Manager Apps`, so Spotlight and Launchpad find it. The app is
ad-hoc signed: macOS asks for the microphone again after each update.

**Without Nix**: download from the [releases](https://github.com/aciceri/omfp/releases); each one comes with Bun and
the daemon.

- **macOS (Apple silicon, macOS 14.5+)**: run
  `curl -fsSL https://github.com/aciceri/omfp/releases/latest/download/install.sh | sh`. It downloads the app,
  checks it against `SHA256SUMS` and puts it in `/Applications` (`OMFP_APPLICATIONS=~/Applications` for another
  folder); run it again to update. Or open `omfp-<version>-macos-arm64.dmg` and drag omfp to Applications: unless a
  release says it is notarized, macOS then refuses to open it the first time: open it once, then allow it in System
  Settings → Privacy & Security → Open Anyway (or run `xattr -dr com.apple.quarantine /Applications/omfp.app`).
- **Linux desktop (x86_64, Flatpak)**: `flatpak install --user omfp-<version>-linux-x86_64.flatpak`, then start omfp
  from your app menu or with `flatpak run io.github.aciceri.omfp desktop`. The window lives in the sandbox, but the
  daemon, the agents' commands and the commands of jobs run on your machine on purpose (they need your tools and
  repositories), so the app has full access to your account. Keep workspaces and repositories in your home directory.
- **Linux server (x86_64, glibc)**: unpack `omfp-<version>-linux-x86_64.tar.gz` and run `./omfp-daemon`, then open
  the URL it prints (the browser UI, no desktop window).

To check a download, compare `shasum -a 256 <file>` (macOS) or `sha256sum <file>` (Linux) with its line in the
release's `SHA256SUMS`.

### Running the daemon as a service

`omfp desktop` starts a daemon in the background when none answers, and it keeps running after the window closes; it
appends its log to `daemon.log` in the data directory. On Linux that daemon runs under `omfp daemon --tray`, which
shows it in the system tray with its threads and a menu to open windows and quit it. To have the daemon started with
your session and restarted when it fails, run `omfp daemon` (every argument goes to the daemon; `--tray` first) as a
systemd user service (Linux):

- **home-manager**: import the flake's module and enable it; it restarts the daemon whenever the package changes.

  ```nix
  imports = [ omfp.homeManagerModules.default ];
  services.omfp = {
    enable = true;
    tray = true;            # in the system tray, with the graphical session (needs the `omfp` package)
    # package = omfp.packages.${pkgs.system}.omfp-headless;   # a server: no window, no tray
    # extraArgs = [ "--listen" "127.0.0.1:7421" ];
  };
  ```

- **NixOS without home-manager**: `systemd.packages = [ omfp.packages.${pkgs.system}.omfp ];` and
  `systemd.user.services.omfp.wantedBy = [ "default.target" ];`. A profile install: `systemctl --user link
  ~/.nix-profile/lib/systemd/user/omfp.service && systemctl --user enable --now omfp`.
- **Elsewhere**: copy [contrib/systemd/omfp.service](../contrib/systemd/omfp.service) to `~/.config/systemd/user/`,
  put the path of your `omfp` in its `ExecStart` (in place of `@omfp@`), then `systemctl --user enable --now omfp`.

The service runs with the user manager's environment: tools the agents need must be on its `PATH`
(`systemctl --user show-environment`; `systemctl --user import-environment PATH` from your session, or `Environment=`
in the unit). Its log goes to the journal. After an upgrade, `systemctl --user restart omfp` switches to the new
package; a stop marks the turns it cuts, and their threads offer Resume.

## First run

A fresh omfp is logged in nowhere, so no thread can start yet: the window welcomes you with **Log in to a provider**
(or type `:login`), and offers your standalone pi's logins when it finds some (see [Logging in](#logging-in)).

omfp has no provider code of its own: pi runs every login and talks to the models. A ChatGPT or Claude plan or an API
key works if pi supports it; whether your provider's terms allow that use is between you and your provider.

**omfp is built for yolo mode.** A new thread's agent runs commands and edits files without asking, with your user's
permissions, and nothing sandboxes it. That is what lets agents work in parallel and reshape the workspace while you
are away, and also why omfp can be unsafe if you don't know what you are doing (with great power comes great
responsibility). Run it on machines, accounts and repositories you are willing to hand to an agent. An init file can
ask before a tool call (`ctx.on("tool/before", …)`, see `omfp://docs/widgets`).

## Settings

omfp reads `config.toml` in its config folder, `~/.config/omfp-next/config.toml` (`--config <dir>` picks another
folder). The file is optional; unknown keys are errors. The daemon's other options are command-line flags
(`omfp daemon --help`).

```toml
[daemon]
# delete_archived_after = "7d" # delete threads archived this long ago (m, h, d, w), checked hourly; "never" keeps
                               # them. Also from a window: `:set delete_archived_after=30d`

[ui]                           # also set from the window: `:set font_size=15`, `:density compact`
density = "normal"             # compact | normal
font_size = 17                 # px, 10–28
motion = "full"                # full | reduced | none
notifications = "background"   # background | always | never
theme = "synth"                # synth | catppuccin | gruvbox | tokyo-night | nord | solarized | rose-pine | graphite
                               # | paper | clay | primer | accent | matugen (the user theme below)
skin = "crush"                 # crush | boring: the calm, neutral look (`:set skin=boring`), with any theme
recent_threads = 20            # hidden threads a window keeps for instant switching (window memory), 0–100
                               # or "all" (every thread opened in the window; a long thread holds several MB)
live_voice = "sol"             # the voice of live sessions (`:voice maple`), from the next session on

[ui.fonts]                     # prose, ui, code: CSS font families
prose = "Literata, serif"

[keymap]                       # normal mode (Threads and View); [keymap.threads], .view, .insert, .cmdline the others
"Space t" = "window.theme"     # a command id (`:describe-key`, `?` lists them)
"g g" = ""                     # removes a default binding
```

The file applies live, as do the windows' changes to it. A user theme is the CSS file `theme.css` next to it, followed
live (the matugen template in `contrib/matugen` makes one); `omfp theme set <file> [--daemon <url>] [--token <t>]
[--data-dir <dir>]` sends a theme to a running daemon instead, a remote one included, and `omfp desktop --connect <url>
--token <t>` pushes this machine's `~/.config/omfp-next/theme.css` to the daemon it connects to. The windows show it
with the `matugen` theme (`:theme matugen`), over Synth; any other theme leaves it stored but unused. Keys a workspace
binds in its init files apply over `[keymap]` while that workspace is current.

## Status

Pre-1.0 and under active development: changes per release are in [CHANGELOG.md](../CHANGELOG.md) and on the
[releases](https://github.com/aciceri/omfp/releases) page. The specifications are in
[docs/specs-next](specs-next/README.md).

## Licence

GPL-3.0-or-later, see [LICENSE](../LICENSE). The bundled fonts are under the SIL Open Font License
(`ui/packages/kit/fonts/`); the logo in [docs/brand](brand/README.md) is drawn from Commit Mono's outlines.
