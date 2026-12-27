# The omfp window

*AI-assisted updates to sign-in and the command palette by OpenAI Codex (GPT-6). Reasoning effort unavailable.*

What the user sees around the widgets, so you can point at it ("press `Space v`", "pick Review in the mode line"),
with the default flavor loaded (omfp://docs/flavor): its slots hold the left column (`omfp:threads`), the mode line's
view tabs (`omfp:views`) and the phone's bar (`omfp:areas`), and most keys below are its. Without it the window is the
core: the view, the `:` line and a "No flavor loaded" hint. omfp://keymap lists the keys and commands; `:help` shows
them in the window.

## Left column

A filter field, then one section per workspace: its threads with their state marks (running, awaiting input, failed,
idle, unread) and "+ thread" (a draft; the thread is created with its first message), then "Jobs (N)" and "Archived
(N)" rows. At startup the daemon finds workspaces in visible directories directly under `--home` (default
`~/.omfp`) and at explicit `--workspace` paths. No `.omfp/init.ts` is required. "+ workspace" (`Space w`)
creates a new folder, optionally with a link to a path (`/…`, `~/…`). Rows and sections reorder by drag
or `Alt-ArrowUp`/`Alt-ArrowDown` (agents: `workspaces.reorder`, `threads.reorder`); a thread dropped on another
workspace moves there. Selecting a thread makes its workspace the **current workspace**: the view, the init file's
views, keys and window modules, and `:widget add` follow it. `Space b` hides the column in a wide window; under
1100 px it folds into a strip; on a phone it is one of the bottom bar's areas. Delete (`×`, `:delete`, middle click)
removes a thread's history at once, without confirmation; Archive keeps it.

Subagents an agent starts (`task`) are **child threads**, indented under their parent (a chevron folds them). A child
is read-only unless its agent asked for an interactive one: its parent's agent drives it, the user watches; the
parent's `task` card links it. A finished child is archived and stays readable. Archiving or deleting a parent while
children still run asks whether to stop them. An agent's background commands (`job_start`) nest under its thread too,
while they run (command, elapsed time) and 10 s after they end (a failed one until the thread is opened); a press
opens the thread and the job in `omfp:background`.

`Space /` (`:threads`) is a fuzzy thread picker with live preview; `/` (`:search`) searches the current conversation.

## Command palette

Open **Commands**, press `Cmd-K` on Mac or `Ctrl-K` outside a text field, or enter `:palette`.
Use `Ctrl-Shift-P` while drafting to leave `Ctrl-K` available for line editing. On a phone, tap
**Commands** or swipe sideways across the middle of a message. Tap the search box when you want the
keyboard. Pull down on the handle to close.

On the **All** tab, look below pins and recent commands for **Quick actions**. Choose **Review access**
on a native chat to compare Full YOLO and Supervised profiles, or open swarms to see recent runs.
An exact pin takes the place of its quick action. Search still finds the original command.

Try `>full yolo` to review access on a native chat, `>swarm` for workers and recent runs,
`@release` for conversations or `#review` for views. Quotes keep words together. **Archive** includes
archived threads. Arrow keys move the selection, Enter opens it and Escape goes back.
Choose **Customize** or enter `:shortcuts` to inspect the workspace's actions, see inactive bindings or
undo the last edit. To change it for the user, see omfp://docs/keys.

## Mode line

The bar at the bottom of the view area: the **mode pill** (`THREADS`: keys switch threads; `VIEW`: keys go to the
focused widget; `INSERT`: a text field; `COMMAND`: the `:` line; vim's mode in a file editor), the thread's title and
state, the **view tabs** (`Default · Review · Ops`; a click switches), the newest **notice**, the messages button
(`:messages`) and *Hide/Show panel* for the view's `side` tabs. Results of user actions show as toasts at the bottom
right; `:messages` lists the last 100.

## File and widget tabs

Files open as tabs of the view's `main` tabs, after its own tabs. A widget the view does not show opens there too
when something reveals it (the header's `N in background` badge), titled with its name; a view without `main` floats
it in a panel. These tabs are per window and workspace, in italics, and close with `×`, a middle click or Delete.

Layout tabs close the same way unless alone or holding the chat. A tab declared in an init file is hidden **only in
this window**, remembered per workspace and view. Undo, the tab bar's `↺ N` button or `:tabs-restore` brings it
back. Closing a live tab (for example one added with `:widget add`) changes the view for **every window**; the
toast's Undo restores it. See omfp://docs/views.

## Context menus

A right click on a message (*Fork from here*, *Copy*), a file reference (*Open*, *Copy path*) or a thread row
(*Archive*, *Copy conversation*, *Export*) opens omfp's menu; `Shift-F10` opens the focused item's. Widgets and window
modules add items (omfp://docs/keys).

## The `:` line

`:` (or `Space :`) opens it; typing filters commands, Tab completes, Enter runs. Built-in ids are `<area>.<verb>`
(`view.switch`), the short names their aliases. The ones you will point at most:

| Command | What it does |
| --- | --- |
| `:view <id>`, `:view-reset` | Switch view; after confirmation, drop the workspace's live view changes in every window and restore the tabs hidden in this window. |
| `:tabs-restore` | Show the declared tabs this window hid in the current view. |
| `:widget add <reference>`, `:widget copy omfp:<name> [<new name>]` | Add a widget to the current view (a live change); copy a built-in or flavor widget into the workspace's `.omfp/widgets/` (omfp://docs/flavor). |
| `:reload-init` | Run the init files again. Editing them does nothing until then. |
| `:open <path>[:<line>]`, `:copy-path` | Open a file next to the chat; copy a path. |
| `:new`, `:workspace`, `:rename`, `:archive`, `:delete`, `:fork` | Threads and workspaces. |
| `:stop`, `:stop!`, `:restart`, `:compact [focus]` | Stop the thread's pi (with its background commands; `!` also its spawned threads); restart it; compact its context. |
| `:tag <tag>…`, `:untag <tag>…` | Tag the thread or remove tags. `#tag` in the palette or the thread filter finds tagged threads. |
| `:approvals [yolo\|write\|always-ask\|always-ask-cached]` | The thread's approval mode (only a window may loosen it). |
| `:copy`, `:export` | The conversation as Markdown to the clipboard / a file. |
| `:jobs`, `:job-run <name>` | Declared jobs. |
| `:theme`, `:set <key>=<value>` | Appearance and settings (omfp://docs/settings). |
| `:app`, `:app-full` | The current view as an installable app of its own (`/app/<workspace>/<view>`). |
| `:login [<provider>]`, `:logout <provider>`, `:model` | Logging in; the thread's model. |
| `:help`, `:describe-key`, `:describe-command <name>`, `:messages`, `:notice`, `:push [on\|off]` | Help and notices. |
| `:/<name> [args]` | A command pi announces for the selected thread (extensions, prompt templates, `/skill:<name>`): puts `/<name> [args]` at the start of the composer, before what you typed, without sending it. |

## Installed apps and offline startup

On an origin that supports service workers (HTTPS or localhost), open the main app and each view you want to use
while connected first. After the cache is ready, the browser can open the same screen while it reconnects. You can
edit a draft before the daemon responds. Sending requires a connection; drafts are not sent automatically.
When an update is ready, closing the browser tabs and installed app windows using the old version lets the update
take over without breaking those windows.

The browser keeps a limited cache of layouts and previously loaded widget code, not conversations, files, saved
widget state from the daemon, or arbitrary data passed to widgets as props. Widgets can keep their own offline data
in `localStorage` or IndexedDB. A widget that needs live data or whose code is not cached may not work until the
daemon responds. Clearing the browser's site data removes these local copies.

## Keys and the composer

The window starts in Threads mode: `j`/`k` switch threads, `v` or `Enter` enter View mode, `i` the composer, `Esc`
steps back (Insert → View → Threads). `Space` opens the leader menu (which-key); `Space v` picks a view, `Space f` a
file, `] v`/`[ v` cycle views, `Alt-j`/`Alt-k` threads from anywhere, `Ctrl-c` interrupts the turn.

In the composer Enter sends (while the agent works it steers the turn; Ctrl-Enter queues a follow-up), Alt-Enter adds
a line, `@` suggests files, `/` pi's commands (`:/` lists the thread's own ones too). `Up` with the caret on the
composer's first line recalls the prompts you sent (this thread's first, then its workspace's, then every other,
newest first within each); `Down` on the last line goes back and, past the newest, restores what you had typed. `u` in
Threads/View mode restores the last draft `Ctrl-c` cleared. Readline keys (`Ctrl-a`, `Ctrl-e`, `Ctrl-k`, …) edit.

## Logging in

Choose the harness first. **Pi** uses `:login` in omfp. For a native thread, choose **+ thread** in the
workspace and open **Harness and account**. Claude Code (Claude Agent SDK), Codex (app-server) and
Antigravity (`agy acp`) each use the selected CLI profile on that machine. Sign in separately in that
profile. Starting a new login in your ordinary CLI can interrupt other sessions using it.

omfp keeps its own Pi credentials on the daemon's host (`<data-dir>/pi-agent/auth.json`).
These are shared by the daemon's Pi threads and windows, never with standalone pi. `:login` and the **Log in** buttons in the welcome
screen and model picker open the provider picker. `:login anthropic` skips the picker. The provider's page opens in
a new tab; if a dialog asks for a code or callback URL, paste it there. A running thread can use a saved login on
its next prompt or model change without a restart. `:logout <provider>` removes omfp's stored Pi credentials for that provider.

A provider without a browser login asks for its API key: `:login google` takes a Gemini API key. The picker lists these
after the browser logins, with the key's name.

Instead of a login, an API key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, …) works in the daemon's
environment (restart the daemon) or in that file; the first-run welcome says where.

## Agents and the window

Each window reports to the daemon what it shows: its thread, focus, views and where each comes from, the commands
init files and widgets added, its errors. You read them with `windows.list` and `windows.state` (through
`omfp_call`), and run a command in a window with `windows.run`, as `:<command> <args>` would: only registered
commands, never code. A command `<widget>.<…>` of a widget of the shown view in a tab not selected (or closed in that
window) selects the tab first and runs once the widget registered it. omfp://docs/checking puts them in a loop.

A window of `omfp desktop` also reports its native window as `desktop: { host, pid, title }` (`null` in a browser):
every window of the desktop app's process has the same `app_id` (`omfp`) and pid, but a title of its own: what it
shows, then a suffix numbering it, `Fix the parser — omfp · 1`, `work — omfp · 2` (the selected thread's title, else
the view's), or `omfp · 3` with neither. A script finds the window manager's window of a `windows.list` entry by `pid`
and `title` (in the window manager's list of windows) when `host` is its machine. The title follows the window's
thread, and `desktop.title` with it: read `windows.list` right before matching, never a title kept from earlier.
