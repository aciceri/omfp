---
title: Harnesses and accounts
description: Run Pi, Codex, Claude Code or Antigravity. Choose the account for a new conversation and decide which tools it gets.
sidebar:
  order: 6
---

*AI-assisted guide by OpenAI Codex (GPT-6). Reasoning effort unavailable.*

A **harness** runs the conversation. It remembers the session, calls the model and operates its own
tools. Pi comes with omfp. To use an existing Codex, Claude Code or Antigravity installation, give its local daemon
a **profile**. A profile says which installation, sign-in, project folders and permissions to use.

For example, start a Claude thread on Work. [Open it from a phone](../continuing-a-chat/) and
your next message still uses the same work sign-in. To ask another account, send an edited part
of the conversation to a new thread here or on Home. To balance new tasks automatically,
[start a swarm](../swarms/) with the eligible accounts.

## Which sign-in do I need?

Choose **+ thread** in your workspace and open **Harness and account**. If the
button says **Pi**, that is the current selection. Check the machine and profile
before you sign in. Choosing a profile in the picker does not sign you in.

| What runs the thread | Where to sign in |
| --- | --- |
| Pi | Use `:login` in omfp and choose a provider. The daemon keeps this login for Pi. |
| Claude Code | Sign in with the Claude Code CLI in the chosen profile. The Claude Agent SDK uses that profile. |
| Codex | Sign in with the Codex CLI in the chosen profile. Its app-server runs the thread. |
| Antigravity | Sign in with the Antigravity CLI in the chosen profile. omfp uses `agy acp`. |

For example, logging in to Anthropic through Pi leaves Claude Code's sign-in
unchanged. A native thread can start without any Pi login. With `--no-pi`,
choose a native profile before sending.

## Start with one local account

Use `omfp daemon --help` to check the options without opening or migrating the store.

1. Install the agent on the machine that will run it. For Claude Code, install the Claude Agent SDK
   (`@anthropic-ai/claude-agent-sdk`) there too. Use the absolute path to the SDK's JavaScript entry file.
   For Codex use an executable that supports `app-server`. omfp supplies the app-server arguments.
   For Antigravity see [the local CLI setup](#use-antigravity-on-one-machine).
2. For [Claude on macOS](#use-claude-with-macos-keychain), keep your Mac login home. Otherwise
   create the profile's home directory. Sign in with the vendor's own CLI using that directory as
   `HOME`. For Claude Code set `CLAUDE_CONFIG_DIR` to its `.claude` subdirectory. For Codex set
   `CODEX_HOME` to its `.codex` subdirectory. Confirm the account in that environment. Keep each
   account's store on its own machine.
3. Put `harnesses.json` in the daemon's config directory, normally `~/.config/omfp`
   (`$XDG_CONFIG_HOME/omfp` or the explicit `--config` directory). Keep these settings outside
   the project. Use a regular UTF-8 file owned by the daemon user or root, with mode `0600`.
   Each settings file has a 256 KiB limit.
4. Open the project as an omfp workspace. Create a thread. In the message box, open the button that names the
   model and choose the account.
   Check the account, node, access and tool policy before sending. With no native profiles, Pi stays
   the default. To run only native profiles, start `omfp daemon --no-pi`.

Before starting a Codex login, check which profile your terminal uses. A new
login can replace the credentials in that profile and interrupt other sessions.
For a test, start with a new private home and a separate `CODEX_HOME` on the
machine that will run Codex. Keep your regular terminal's settings unchanged.
Check the account and workspace on the vendor page. A profile label alone
cannot confirm the account.

Here is Work's `harnesses.json`. Replace the paths, node, account labels and sign-in email. Use the
actual absolute project path after resolving symlinks. The first entry alone is enough for supervised
work. The second explicitly allows unattended turns on the same account. Leave it out until you want that.

```json
{
  "version": 1,
  "node": "work",
  "slots": 2,
  "profiles": [
    {
      "id": "office",
      "kind": "claude",
      "account": "company",
      "home": "/srv/work/agent",
      "login": "developer@company.example",
      "command": ["/opt/agents/claude"],
      "sdk": "/opt/agents/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs",
      "access": "supervised",
      "tools": "omfp",
      "slots": 1,
      "workspaces": ["/srv/work/atlas"]
    },
    {
      "id": "office-pool",
      "kind": "claude",
      "account": "company",
      "home": "/srv/work/agent",
      "login": "developer@company.example",
      "command": ["/opt/agents/claude"],
      "sdk": "/opt/agents/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs",
      "access": "full",
      "tools": "omfp",
      "slots": 1,
      "workspaces": ["/srv/work/atlas"]
    }
  ]
}
```

For Codex, use an entry like this in `profiles`. Each harness has its own session format.
There is no intermediate Pi session for either native harness.

```json
{
  "id": "codex-work",
  "kind": "codex",
  "account": "company",
  "home": "/srv/work/codex-user",
  "login": "developer@company.example",
  "command": ["/opt/agents/codex"],
  "access": "supervised",
  "tools": "omfp",
  "slots": 1,
  "workspaces": ["/srv/work/atlas"]
}
```

## Choose a model and effort

The message box starts with a button naming the model and its effort. It opens the accounts, the models of the chosen
account and the efforts of the chosen model. The models come from that account's own CLI, so the list is what its plan
offers; earlier models are behind **Show more**.

- In a new chat, choose any account, model and effort before the first message. This browser remembers the last
  model and effort on each account unless you set a default or your daemon chooses by plan allowance.
- In an existing chat, change the model or effort at any time, also while it is stopped. The change applies from the
  next turn and stays with the chat. An effort the new model does not take changes to that model's default.
- A chat keeps its account. **Other account…** starts a linked chat on another one.

`:model` opens the same list.

### Set a default for new chats

Choose a native account and model in a new chat, then press **Use for new chats**. The choice applies to this
workspace in this browser. You can still pick another model for one draft. **Use automatic** returns to the
daemon's recommendation. On a machine without allowance readings, **Clear default** returns to the profile order.
Existing chats keep their model.

### Choose by remaining plan allowance

The daemon owner can define `harnesses.allowances` in the user init file. Return an observation like this one
from a trusted local quota reader. Use the original measurement time in Unix milliseconds. Include only frontier
models you want to use automatically, with exact CLI IDs and the smallest percentage left across each model's
applicable plan limits. Leave out extra credits, paid overage and unknown balances.

```ts
ctx.methods.define("harnesses.allowances", async () => {
  const { at, remaining } = await readOfficePlan()
  return {
    version: 1,
    at,
    models: [{ profile: "office", kind: "claude", account: "company", model: "claude-opus-5-6", remaining }],
  }
})
```

Provide your own `readOfficePlan` using your provider's quota reports. The daemon compares at most 64 entries.
The largest remaining percentage wins among eligible profiles in `prefer` with the same access, tools and login
checks as the first choice. Ties follow the workspace order, then the order of the entries. A percentage measures
a share of a plan. The number of messages that share buys varies by provider and model.

If a reading is over five minutes old, invalid or exhausted, choose an account and model yourself. If the
recommendation changes while you type, open the picker to review it. The daemon checks the choice again before
creating the chat. The provider controls charges and any paid usage after plan limits. A pin bypasses quota ranking.

Upgrade the daemon and windows together before enabling the hook. An older window follows the account default
and ignores the allowance policy. An older daemon rejects a pinned request. Clear the pin before rolling back.

## Use a profile in every workspace

List a folder in `workspacesIn` to offer a profile in every workspace directly inside it, including
the ones you create later. Use the resolved path. `workspaces` still adds single projects.

`prefer` sets the order of the accounts. Without a pin or allowance policy, a new chat starts on the first profile its workspace may
use. An entry in `overlays` puts other profiles first in one workspace. Neither gives a profile access
to a workspace.

```json
{
  "version": 1,
  "node": "work",
  "prefer": ["office", "codex-work"],
  "overlays": [{ "workspace": "/Users/lee/.omfp/atlas", "prefer": ["codex-work"] }],
  "profiles": [
    {
      "id": "office",
      "kind": "claude",
      "workspacesIn": ["/Users/lee/.omfp"]
    }
  ]
}
```

The profile is shortened here. Keep its other fields. A full access profile in `workspacesIn` runs
without asking in every one of those workspaces.

## Use Claude with macOS Keychain

The browser can say the sign-in succeeded even when Claude Code could not save it.
If macOS asks to reset the Keychain during this setup, cancel. A temporary `HOME` can
hide your login Keychain. Keep your usual Mac home and choose a private directory for
Claude Code instead. Use the same absolute directory for sign-in and for omfp.

For example, create `/Users/lee/.omfp-claude-work` with mode `0700` as the user running
the daemon. In that user's ordinary terminal, replace the example path and run

```sh
env CLAUDE_CONFIG_DIR=/Users/lee/.omfp-claude-work claude auth login --claudeai
env CLAUDE_CONFIG_DIR=/Users/lee/.omfp-claude-work claude auth status
```

In the Claude profile above, set `home` to `/Users/lee` and add
`"claudeConfigDir": "/Users/lee/.omfp-claude-work"`. For a personal account use a
different directory, account label and expected `login`. Use the actual directory
in both places. A symlink in the last path component is refused. The Mac user can
still access both directories. Use separate operating system accounts when that matters.

Upgrade the daemon before adding this optional field. Older versions reject the
unknown setting. Without it the same profiles continue using `home/.claude`.
Changing a thread's selected directory stops further sends until you restore it.
Keep the original settings with your backup for rollback.

## Use Antigravity on one machine

Install Google's `agy` CLI. Create a separate home owned by the daemon user with mode `0700`.
Keep its `.gemini` directory under that home. The CLI can save sign-in data to disk, so keep
the whole home private, outside your project, shared folders and sync services.

If your account supports personal sign-in, run this once as the daemon user. Replace the paths
with your own. Use a CLI that supports profile-local file storage.

```sh
env HOME=/srv/work/agy-user GEMINI_HOME=/srv/work/agy-user/.gemini \
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 AGY_ACP_FORCE_FILE_STORAGE=1 AGY_CLI_DISABLE_AUTO_UPDATE=true \
  /opt/agents/agy acp --gemini-dir /srv/work/agy-user/.gemini --app-data-dir antigravity-acp --disable-telemetry --login
```

omfp requests the same storage settings on every launch. The CLI owns sign-in. If you previously
used the system keychain, sign in again in this profile. An earlier preview's saved Antigravity
thread keeps its history but cannot switch storage silently. Start a new thread after checking
the account. Update the CLI yourself when needed. For supported authentication methods see
<https://antigravity.google/docs/ide/extensions/acp/>.

Add the following entry to the `profiles` array after updating both the window and daemon.

```json
{
  "id": "agy-work",
  "kind": "antigravity",
  "account": "office",
  "home": "/srv/work/agy-user",
  "command": ["/opt/agents/agy"],
  "access": "supervised",
  "tools": "omfp",
  "slots": 1,
  "workspaces": ["/srv/work/atlas"]
}
```

omfp supplies `acp` and all arguments itself. The CLI uses its own model, hooks, permissions and
tools. Omit `model`, `sdk`, `login` and `organization`. ACP cannot confirm the account email for this
adapter. Check it in the CLI. This profile stays local and cannot be lent to another machine.
With OMFP tools, Antigravity receives a private MCP server for each turn. No global
MCP settings change. Try asking it to list the workspace's palette commands using
`omfp_catalog` and `omfp_call`. In Supervised mode, a request to call the server
can precede a separate approval for the actual workspace operation.

A reply reopens the same Antigravity session in a new process. Wait for a turn to finish or queue
the next message. Use omfp tasks for work that needs to keep running beyond a turn. Native background
tasks may stop when the CLI closes. Only the session ID and omfp's display history survive in omfp.

Both access levels require the CLI's default permission mode. Its own rules can already allow or deny an
action. For permission requests it sends to omfp, **Supervised** shows a command or file operation when
there is enough detail to decide. **Full YOLO** can grant an identified action once after checking the
profile again. Neither mode stores a permanent allow rule or answers multiple-choice questions.
If a request cannot be represented, omfp declines or cancels it.

## What the choices mean

| Setting | What happens |
| --- | --- |
| `id`, `node`, `account` | Short public labels. Use 1–63 letters, digits, dots, underscores or hyphens, beginning with a letter or digit. Give each node and each profile a distinct name. Use the same account label for aliases of one sign-in. |
| `login` | The exact email the SDK must report before a prompt or an approval sent by omfp. A missing or mismatched answer stops the send. Omitting this field gives an unchecked local profile. A label alone cannot verify a sign-in. |
| `organization` | Optional extra check with `login`. Match the exact Claude organization or Codex workspace name reported by the harness. Useful when one email belongs to two organizations. |
| `checkedWorker` | Add a separately verified worker to an unchecked Full YOLO Claude or Codex profile. Give it its own `id`, a required `login` and an optional `organization`. This worker always uses native tools only. |
| `slots` | Maximum simultaneous managed turns, 1–32. Node and account limits both apply. Aliases of the same provider and account share the smallest configured limit and must agree on login checks. A busy ordinary thread also consumes capacity. |
| `model` | Optional model identifier for Claude Code or Codex. Omit it to use the harness default. |
| `workspaces` | An explicit list of eligible project roots on this machine. A parent directory does not grant every project beneath it. |
| `tools: "native"` | Pure harness mode. omfp adds no workspace tools. The harness keeps any tools and settings it loads itself. |
| `tools: "omfp"` | Default for local profiles. The agent can discover and call workspace tools and propose live changes. |
| `includeNativeChats` | Optional. Add the bridge to matching saved local chats when the daemon restores them. Defaults to false. |

The window sees the public labels and whether sign-in verification is required. The executable, SDK,
login and home stay in local settings. The child process gets the chosen home and a limited environment.
omfp does not pass through provider keys or the daemon's token. A shared OS account can still read
files it owns. Give mutually untrusted projects separate OS users or machines.

### Give existing chats OMFP tools

For a new local profile, omit `tools` or set it to `"omfp"`. To keep a profile independent
of OMFP's tools, set `"tools": "native"`. Neither choice changes the agent's login.

To connect existing native-only chats, update the window and daemon first. On the original
profile set `"tools": "omfp"` and `"includeNativeChats": true`. Keep the account, command,
access, sign-in settings and project unchanged. Wait for work to finish and restart the daemon.
Check for **OMFP tools** on the chat, then ask it to list the palette commands. omfp uses the
same vendor session and display history. Existing swarm assignments keep their original tools.

Removing the flag withdraws this extra grant. To reopen the old chats in pure mode, restore
the original profile and restart. Chats created with the bridge still need a matching bridge
profile. Before downgrading, restore the previous configuration and keep a copy of the newer one.

### Permissions and tools are independent

| Access | Codex | Claude Code | OMFP bridge |
| --- | --- | --- | --- |
| Supervised | `workspace-write` with `on-request` | `default` | Ask once for each change. |
| Full YOLO | `danger-full-access` with `never` | `bypassPermissions` | No routine confirmation. Denials stand. An explicit question can block a task. |

Full YOLO can run commands as the local OS user, change files outside the project and run local code.
Use it only for projects, accounts and machines you trust. Workspace hooks cover calls through omfp.
The native harness controls its own tools. A profile limits which sessions omfp will launch. It does
not isolate processes from files, project settings or other programs running as the same user.

An approval dialog can stay open while someone changes a profile. Before omfp sends **Allow** to
a harness it checks the profile again, including any required sign-in. If the check fails,
omfp withholds approval and closes the question. You can always refuse. Stopping a turn cancels a
pending check. Removing a profile cannot undo a command already running or stop a native tool
that the harness can use without asking omfp.

For Claude Code with **OMFP tools**, use an Agent SDK and CLI pair that supports `setMcpServers`.
omfp sends the bridge settings through the running session so the tool key stays off the command line.
If the pair cannot add the server, update them together or choose **Native tools only**.

For Codex, omfp checks the tools on the current thread. Older app-servers report a successful
connection separately from the list of tools. Both must match before a prompt can go out.
On an older build a resume may also return the entire history. If the reply exceeds 8 MiB,
omfp stops the connection. Update Codex and reopen the same thread. See the
[tested versions](../adapters/#tested-installations).

A local agent with the bridge can call `omfp_catalog`, then `omfp_call` with the activation it just read.
If a tool changed, fetch the catalog again. In a managed turn the catalog includes `task` and `task_wait`.
With `omfp_eval`, a named plugin can stage a new method, tool, widget or view. Before replacing a
widget, omfp compiles its entry and relative script imports, checks for a default export and checks the
files again at activation. The preview allows 64 files, 1 MiB of source and 1,024 relative imports per
proposal. A failed or stale preview leaves the previous registrations active. Use a new file for a
candidate. Existing files are live, and a change to one is visible even if the proposal fails. Only
the window can test the actual rendering.

Explicit live evaluation requires full access and replaces the old plugin first. Neither form can undo
arbitrary filesystem changes. Keep lasting plugin code in `.omfp/init.ts`. For saved shortcuts,
command presets and text panels, use [Workspace changes](#review-workspace-changes).

## Put a command on a shortcut

Open **Commands** in the bottom bar or press `Cmd-K` on a Mac. Elsewhere, use `Ctrl-K` outside
a text field or `Ctrl-Shift-P` while writing. You can also enter `:palette`. On a phone, tap
**Commands** or swipe sideways across the middle of a chat message. Tap the search field to type.
Pull the handle down to close the palette.

Search for `>swarm` to review recent runs or `>full yolo` to check the access options for a native chat.
Use `@` to find conversations, `#tag` for tagged conversations and quotes to keep words together. The arrow
keys move the selection. Enter opens it. Escape returns to your draft.

To tag the open conversation, choose **Tag thread** in the palette or enter `:tag favourite work`. `:untag work`
takes a tag off again. Search for `#favourite` to list what you tagged, `#favourite budget` to narrow it down, or
`#` alone for everything with a tag. A search without `#` ignores tags. The filter above the thread list works the
same way.

In **Commands → Customize**, type what you want to change. **Review in chat** prepares a draft.
You can use the current chat if it has OMFP tools. From a native-only chat, choose a new local
profile with those tools. Check the account, machine and access level before you send. OMFP keeps
your existing drafts and never sends the request for you.

You can also ask directly in Pi or a local Codex, Claude Code or Antigravity chat with **OMFP tools**.

> Pin “Review swarms” to this workspace. Give it the shortcut Space z s if those keys are free.
> Check the saved action and the shortcut without starting a swarm.

The agent can use `palette_list` to find the command and `palette_edit` to save a preset. A preset can
also run a command that your dashboard registers. Each workspace keeps its own actions, shared by its windows.
Open **Commands → Customize** or type `:shortcuts` to inspect them, find a conflict or undo the last change.
Your original bindings return when you remove a preset. Keep passwords and other secrets out of presets.

## Review workspace changes

Try asking an agent to keep a small status panel beside your chat.

> Add a Build panel with the last result from each machine. Keep one panel and update it in place.
> Save both results together. Leave my current tab and draft where they are.

Open **Commands → Workspace changes** or enter `:changes` to see the last ten edits. Choose **Older**
for another page. Each entry shows who made the change and when. Select one to compare the previous
and saved values. **Step back** shows a preview. **Apply change** records the reversal as a new edit.
Later changes to other items stay in place. If someone has edited the same item again, review their
change first. A later revision can also reverse a reversal.

To make the change yourself, choose **Edit JSON**, paste a layer like this one, and choose **Preview**.

```json
{
  "version": 1,
  "panels": [
    {
      "id": "build",
      "title": "Build",
      "rows": [
        { "label": "Mac", "value": "3 passed", "tone": "good" },
        { "label": "Dune", "value": "Running" }
      ]
    }
  ]
}
```

Give each panel a stable ID. A later edit with the same ID replaces that panel. Other items remain.
To remove just this panel, preview `{"version":1,"removePanels":["build"]}`. Panels display saved text
in the side tabs of compatible views. They do not poll machines or run commands. Agents use
`overlay_inspect`, `overlay_preview` and `overlay_edit` for the same changes.

### Keep a local copy

The first inspection or saved edit seeds the history with any existing palette. Each workspace on
each machine has its own journal and a private Git copy. No files are added to the project. Open
**Local Git copy** for the path under that daemon's data folder and the commit for the displayed head.
You can use `git --git-dir=<path> log --oneline` or clone it into a separate directory for review.
`overlay.json` holds the settings and `revision.json` identifies the edit. Keep secrets out of both.

Use **Edit JSON** to apply entries from a reviewed copy. OMFP never loads edits directly from Git.
If Git is unavailable, the journal retains the changes. Restore Git and **Refresh** to catch up.
If another writer changed the Git branch, preserve that copy separately before moving it aside.
Refreshing rebuilds the copy in batches. The history covers commands, bindings and saved text panels.
It cannot roll back chat messages, program code, accounts or the effects of commands already run.

## Read the activity strip

When a native agent reports only that a tool succeeded or failed without details, a small mark takes the place of its card.
Each succeeded mark represents one call and grows by one square (4 × 4 pixels) per second, rounded up.
A call that took 1.2 seconds spans two squares. A call with no recorded duration gets one square.
A bare failure without context or output draws a cross in the tool’s color (after any multi-second duration bar).
The same tool name keeps its color across chats, though different tools can share a color.

Hover over a mark or tap it to see the tool name, outcome, position in the strip and recorded duration.
Use **Tab** to focus the strip, the left and right arrow keys to move between calls, **Home** or
**End** to jump to either end and **Escape** to dismiss the details. Long strips wrap onto another line.
Failures with details, running tools and calls with recorded inputs or output stay visible separately.

## Continue or hand off

Select **Supervised** or **Full YOLO** on the current chat, or enter `:access`. When there’s one
matching profile for the other mode, select it. Review the destination, tools and text before you start
the linked chat. The original chat keeps its account and permissions. If the other mode is missing, the
owner can add a separate profile on this machine. Full YOLO alone does not grant OMFP tools.

Returning to a native thread resumes the harness's own session. The account stays fixed. A changed
profile, workspace, login or organization can prevent a new turn. Restore the original grant or use
**Continue this chat**. Pick a local account to share the same project files or send a draft to a
paired machine with its own checkout. [Continue a chat on your phone](../continuing-a-chat/)
shows how to review the text, choose an account and get back to the original.

Controls follow the agent. Pi has its own session tree, compaction and model controls. Codex accepts
steering during the active turn. For Claude Code and Antigravity, **Queue next** puts a message ahead of ordinary follow-ups
for the next turn. A command that requires immediate steering can return `unsupported`.

Once Antigravity accepts a prompt, OMFP lets the turn run until the agent finishes, you stop it
or the connection breaks. A prompt still waiting for acceptance can time out.

If you see **No new turn was sent**, the agent never received your latest message. The previous
turn may already have changed files. Check the original session, transcript and project files,
then continue in a new thread with only the work that remains. Restarting the daemon does not
replay an uncertain prompt.

## Upgrade or roll back

Try this version with a separate data directory first, for example
`omfp daemon --data /srv/work/omfp-pilot --workspace /srv/work/atlas`. This separates the daemon's
database and transcripts. Use a disposable workspace and separate profiles to keep project and SDK
writes separate too.

Before an in-place upgrade, stop all daemons using the data directory and back up the entire directory.
Start one current daemon. It migrates old threads as Pi, preserving their IDs. Opening a store upgrades
it even if you have yet to create a native thread. Older builds cannot safely run a mixed store.
Some refuse the newer migration level. Others may report `no such table: threads`.

To roll back, stop the runs on the current version. Reconnect any offline workers, confirm outstanding
stops, and inspect uncertain sends and Git updates first. Shut down the current daemon. Keep the
upgraded directory for its receipts. Start the older binary with `--data` pointing to the untouched
pre-upgrade copy. Restoring a database cannot reverse filesystem changes, remote pushes or provider
activity.
