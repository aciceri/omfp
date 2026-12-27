---
title: Swarms across two laptops
description: Keep a coordinator at work, let new tasks use a second account and optionally review, test and push one combined change.
sidebar:
  order: 8
---

*AI-assisted guide by OpenAI Codex (GPT-6). Reasoning effort unavailable.*

To pick up one conversation on a phone or another computer, [continue the chat](../continuing-a-chat/).
This guide covers running several tasks at once.

A swarm is a set of threads working on one goal. The **coordinator** gets the goal first. When a child
finishes, the daemon returns its report to the same coordinator. A waiting parent gives up its slot,
so even a one-slot machine can finish a tree of tasks.

Suppose Work and Home are both approved for a project. You want the main conversation on Work,
but another Claude account on Home can help with a review. First try a local run. Then enroll
Home for just that project. You can leave Home out of any future run.

## Try it locally

1. Open a new thread in the project. Choose **Swarm** beside the composer.
2. Select **Supervised** and a local account, for example Pi or the `office` profile in
   [Harnesses and accounts](../harnesses/). A supervised run can wait for answers.
3. Give the coordinator a goal such as “Collect two independent reviews of the parser and rank the
   issues.” Use **Add task** twice. Ask one child to read the parser and the other to read the tests.
   For a coordinator with native tools only, list the tasks here. Local agents with OMFP tools can
   also delegate as they work.
4. Set **Slots** to 1 and **Depth** to 1. Choose **Start swarm**. Watch the coordinator wait while
   each child takes its turn. The coordinator gets both reports in its own conversation.

For unattended work choose **Full YOLO** and explicitly select the accounts again. This lets agents
run commands as the local OS user on each machine. It can affect files outside the project. Use
only trusted accounts, machines, code and plugins. Explicit denials still stand. An unanswered
question can block its task while other tasks continue. Closing the window leaves the daemon running.

If the connection drops during launch, check **Recent swarms**. In the same window, reopening the
dialog and choosing the same settings, accounts and tasks lets you retry with the original request ID.
The daemon returns the existing run if it already started. **Allow a separate run** forgets this
request without stopping it. Starting again can then run the work twice. Reloading or closing the
whole window also forgets the request. The launcher keeps this information in memory only.

### Start with Full YOLO on one project

By default the launcher starts in **Supervised**. To preselect **Full YOLO** for a trusted
project, put `"defaultFullSwarmsIn": ["/srv/work/atlas"]` alongside `profiles` in the
starting daemon’s `harnesses.json`. Use the exact resolved workspace path. A parent directory
does not include its children. Remove the entry or set it to `[]` to restore the usual default.
Omit this optional key when using a build that predates the preference.

The launcher names the setting and shows Full YOLO on the start button. Choose the accounts
for each run. You can switch back to supervised access before starting. This preference cannot
change a profile’s permissions, a previous run or an ordinary thread.

## Let Work send tasks to Home

Install a matching version of omfp on both machines. Open the corresponding workspace on each.
Use Work's `harnesses.json` from the account guide, including `office-pool`. On Home, use this
`harnesses.json` with its own local paths and sign-in. A remote assignment requires
`access: "full"`, `tools: "native"` and a checked login.

```json
{
  "version": 1,
  "node": "home",
  "slots": 1,
  "profiles": [
    {
      "id": "home-pool",
      "kind": "claude",
      "account": "personal",
      "home": "/srv/home/agent",
      "login": "developer@home.example",
      "command": ["/opt/agents/claude"],
      "sdk": "/opt/agents/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs",
      "access": "full",
      "tools": "native",
      "slots": 1,
      "workspaces": ["/srv/home/atlas"]
    }
  ]
}
```

### Keep existing local threads

If Home already has local conversations without login checks, changing their profile's `login`
would invalidate their saved grants. On an existing Full YOLO Claude or Codex profile
and no login check, add `"checkedWorker": { "id": "home-pool", "login": "developer@home.example" }`.
Use the email the local SDK reports. You can also specify `organization` inside that object.
Only enroll the new ID in the peer files. It shares the profile's permissions, workspaces, sign-in
and slots. The worker checks the login before each turn. It has native tools only, even when
local chats can change OMFP. No credentials move between machines.

Use one checked worker per provider account. All its local aliases must use the same resolved sign-in
directory. Removing the field retires that worker and leaves the original conversations available.
Upgrade the receiver before adding this field and remove it before rolling back to an older version.

### Connect the two machines

Keep Work on port 7420. On Home run `omfp daemon --listen 127.0.0.1:7421 --workspace /srv/home/atlas`.
From Work, assuming a configured SSH host named `home`, forward the same loopback port and leave the
connection running.

```text
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:7421:127.0.0.1:7421 home
```

Use the same port at both ends so the Host header matches the daemon. The example origin
`http://127.0.0.1:7421` is for Work's daemon to reach Home through that tunnel. A private HTTPS
origin is another option. Give the origin alone, without a path, query or trailing slash.

Create a new, random **32-byte** grant for this direction and project. For example, run
`openssl rand -hex 32` once in a private terminal. Replace `REPLACE_WITH_64_LOWERCASE_HEX_DIGITS`
below with the same result at both ends. Anyone with this value and access to the endpoint can
request unattended work. Store it privately. Use a separate grant from the daemon's window token.
Keep both `peers.json` files owner-only (mode `0600`) in the respective daemon config directories.

Work's `peers.json` **imports** the right to use one profile.

```json
{
  "version": 1,
  "imports": [
    {
      "node": "home",
      "origin": "http://127.0.0.1:7421",
      "workspace": "/srv/work/atlas",
      "project": "atlas",
      "profile": "home-pool",
      "kind": "claude",
      "account": "personal",
      "token": "REPLACE_WITH_64_LOWERCASE_HEX_DIGITS"
    }
  ],
  "exports": []
}
```

Home's `peers.json` **exports** the corresponding profile to Work. Each workspace path is local to
the machine reading the file.

```json
{
  "version": 1,
  "imports": [],
  "exports": [
    {
      "source": "work",
      "workspace": "/srv/home/atlas",
      "project": "atlas",
      "profile": "home-pool",
      "kind": "claude",
      "account": "personal",
      "token": "REPLACE_WITH_64_LOWERCASE_HEX_DIGITS"
    }
  ]
}
```

The configuration grants one direction. For the other, create a **different** grant, add an import
on Home and an export on Work, and arrange a connection from Home back to Work. Work would need
a profile with native tools only for that export. Its local coordinator can keep the OMFP bridge.

## Balance new work

On Work choose **Swarm**, **Full YOLO**, **Refresh remote accounts**. Select `office-pool` and
the remote `home-pool`. Pin **Coordinator** to `office-pool` and choose **Balance across the pool**
for each new task. Try two tasks and two slots. If Work is occupied, Home can take a free task.
To let either machine start the conversation, choose **Balance across the pool** for the coordinator too.

- Only the selected profiles participate. A pinned task waits for its account. Follow-ups keep the
  same native session. A lost reply never authorizes sending the same prompt elsewhere.
- Instructions, selected prerequisite reports and results can cross machines. Each SDK uses its
  local sign-in and sends prompts to its own provider. Without Git delivery, the task uses the project's
  current files on that machine. omfp does not synchronize folders. Keep independent writes apart.
- Set 1–32 slots, 0–8 levels below the coordinator (also subject to the workspace's `agents.maxDepth`)
  and 0–3 retries for confirmed busy refusals. The whole tree can contain up to 64 tasks.
  A waiting parent keeps its saved session and releases its worker. When a child reports back,
  omfp starts a fresh worker on the same account and resumes that session.
- **Set a shared allowance** counts turns or reserves your estimated cents per turn. One turn may make
  multiple model requests. Actual provider charges and subscription usage can differ. Follow-ups need
  room too. **Raise allowance** can immediately release waiting work.

## Optionally review, test and push

Start with a disposable project and a private Git destination. The example uses an existing `main`
branch in a local bare repository. Replace the paths and the command with a check that works in a clean
worktree. Configure Git author identity and access on the machines that will commit changes. Put
`integrations.json` on Work, with the same ownership and permissions as `harnesses.json`.

```json
{
  "version": 1,
  "targets": [
    {
      "name": "atlas-test",
      "workspace": "/srv/work/atlas",
      "branch": "main",
      "destination": "/srv/git/atlas-test.git",
      "suite": "unit",
      "check": ["bun", "test"]
    }
  ]
}
```

For remote workers add a `staging` field to **both** matching peer entries, inside the import and
export objects beside `project`. Give each end its own path or SSH URL for the **same private Git
repository**, separate from the destination. Both machines need read and write access. For example,
use `"staging": "ssh://git@git.example.org/team/atlas-exchange.git"`. This exchanges reachable Git
history, including the base and proposed commits, under `refs/omfp/exchange/`. Use a project with an
appropriate retention policy. The final destination and check command stay on Work.

1. Choose **Full YOLO**, **Review, test and push** and the offered target. Check the branch and
   starting commit. Uncommitted changes stay in the original working directory.
2. Set depth to at least 2. Add 1–31 tasks and select the writer and reviewer accounts for each.
   Each writer works in a separate Git worktree. A reviewer gets its own thread and the specific
   commit. Two tasks make five threads including the coordinator.
3. Leave **Repair on** at **No automatic repair**, or select a local account for one attempt.
   With repair enabled, add at most 30 tasks. Leave room in the shared allowance for the repair,
   a new review, the writer’s response and a coordinator follow-up.
4. **Start and push** authorizes one conditional update. A reviewer must approve the exact final
   commit with `APPROVE` followed by a space and its full ID on the first line. A new edit needs a
   fresh review. A rejection of that commit prevents publication.
5. Work merges reviewed commits in a clean worktree and runs the named check on the combined result.
   If the branch moves before sending, Work rebuilds and tests again, up to three attempts.
   A missing approval always blocks the update.
6. If you enabled repair, a merge conflict or failed test can start a writer on Work. It gets the
   branch head, the reviewed commit IDs and the failed candidate ID when available. It must keep all
   those reviewed changes in the history. A new reviewer checks its commit, then Work merges and
   tests again. A second failure ends delivery. An interrupted check or an uncertain push never
   starts a repair.

The publication checks govern omfp's own update. A Full YOLO agent or check can use whatever
credentials its OS user can access. Restrict write access to shared branches separately if that
matters for your project.

## When something interrupts the work

| In the window | What to do |
| --- | --- |
| A question | In Full YOLO, the daemon withholds the action and cancels that turn’s background jobs before it frees the slot. Check for partial work, then **Send guidance**. The next turn uses the original conversation. |
| Paused | **Resume** permits new dispatches. Pause lets work already in progress finish. |
| Stopping | **Stop branch** cancels a child and its descendants. **Stop swarm** covers the whole run. Keep both daemons reachable until cancellations are acknowledged. A stop cannot undo commands already run. |
| Outcome unknown | Inspect the original thread, checkout and service. A missing reply can follow a completed action. Resolve that uncertainty before starting replacement work. |
| Push unconfirmed | Choose **Inspect branch**. This only reads the target. Restarting also checks an outstanding send without resending it. |
| Suspended because a result could not be recorded | Restore storage, then restart the daemon or use **Stop swarm**. The saved revision determines what happened. |

Use **Show report** to compare the tested commit with the observed branch head. The copy includes
account labels and quoted replies from agents. Check them before sharing.

*AI-assisted guide by OpenAI Codex (GPT-6). Reasoning effort unavailable.*
