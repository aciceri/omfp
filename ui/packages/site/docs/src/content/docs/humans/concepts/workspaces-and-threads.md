---
title: Workspaces and threads
description: Workspaces are directories; threads are pi sessions in them; subagents are child threads.
sidebar:
  order: 1
---

A **workspace** is a directory: every visible directory in the workspaces root (`~/.omfp`), plus each
`--workspace <dir>`. It holds whatever the work needs (repositories, notes, skills) and, in
`.omfp/init.ts`, what omfp looks like and does there. Its threads all run in that directory.

A **thread** is one conversation: a pi session with its own model, history and agent, running in a host of its own.
Threads keep working when no window is open; the left column shows which are running, waiting for you, failed or
unread.

## Declare workspaces in your user init

In `~/.config/omfp/init.ts` (or your `--user-init` file), add calls inside the existing function, alongside
`ctx.plugin(flavor)`. Run `:reload-init` after editing it.

```ts
ctx.workspaces.local("/srv/projects/notes");
ctx.workspaces.remote("docs", {
  machine: "build",
  origin: "https://build.example.org",
  tokenFile: "/run/secrets/build-token",
});
```

- **Local**: use an existing directory's absolute path. Like `--workspace`, this keeps the directory in place
  and restores its threads. Declaring the same directory twice does not duplicate it. Removing a declaration
  does not remove a running workspace; on restart only the usual discovery rules and current declarations apply.
- **Remote (experimental)**: import one workspace by its exact name on the peer. The sidebar shows
  **docs ↗ build**, not a group of machines. Select a thread or **+ thread** to work on that machine in
  the same window. The peer serves the panel with its own theme and widgets, so both daemons need this
  version. The panel signs in separately on first use; no token is put in the URL. Select a local thread
  to return. Switching away closes the remote panel; send or save drafts first.
- **Two-way setup**: on the other machine add a remote declaration naming a local workspace from this one.
  Imports never include other imports. If the connection drops, the last list is dimmed and disabled until
  reconnection. There is no offline queue.

Use a distinct HTTPS root origin reachable by the daemon and the window. HTTP is for loopback only
(for example a local port forwarded through SSH). Use an absolute path for the token file. Reverse proxies must allow embedding from the local origin. The token file on this machine contains
the peer's **full access token**. Protect it like a password and reload the init after rotating it. Configure
only trusted peers: every local window can see imported titles, and selecting a workspace is not an access
restriction on the remote login.

The embedded panel can ask to use the microphone, not the camera. On desktop, microphone access
requires the local page's microphone policy and the site's permission. Markdown exports from the
active peer use the local desktop's downloads folder.

## Child threads

An agent delegates with the `task` tool: each task becomes a **child thread** nested under its parent, running in
parallel in the same workspace. You can watch a child as it works; it is read-only unless the parent made it
interactive. When it ends, its last reply reaches the parent as a message (or through `task_wait`), and it is
archived. Children can start their own children up to `agents.maxDepth` levels (default 2).

```mermaid
flowchart TB
  parent["Thread: fix the release"]
  a["Child: fix the parser bug"]
  b["Child: update the changelog"]
  parent -->|task| a
  parent -->|task| b
  a -.->|result message| parent
  b -.->|result message| parent
```

A thread and its children share a `local://` folder for plans, notes and reports; an agent reads another thread's
transcript at `thread://<id>` and waits for one with `omfp_thread_wait`.

![Two subagents fixing two bugs in parallel, the plan beside them, and the agent asking before shipping](../../../../../../public/carousel/06-agents.webp)

## MCP servers

A workspace's MCP servers come from its `.pi/mcp.json` (pi's project file), its `mcp.json`, its `.mcp.json` (Claude
Code's) and the servers its init files declare (`ctx.mcp.define`), then `<data>/pi-agent/mcp.json` for every
workspace; the first source naming a server wins. Threads get their tools as `mcp__<server>__<tool>`; widgets call
them through the daemon (`useMcp`, `useMcpTool`), with no thread running. The daemon keeps their OAuth logins in
`<data>/pi-agent/mcp-auth.json`; the `omfp:mcp` widget shows the servers and what a thread's session made of them.
