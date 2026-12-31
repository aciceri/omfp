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
- **Remote (experimental)**: import one workspace by its exact name. The sidebar shows **docs ↗ build**
  beside local workspaces. Select a thread or **+ thread** to work on the peer without a second login.
  The window keeps its theme and user keymap. Widgets, commands, files and terminals use the peer.
  As with local threads, **×** or a middle click archives the thread on its own machine. Expand
  **Archived** to restore it, or use **×** or a middle click there to delete it permanently.
  The thread's context menu also offers copying and exporting the conversation.
  Switch back by selecting a local thread. Unsent drafts stay in memory while the window is open.
  Peer thread links stay in this window. Opening a view as a separate app is available only locally.
- **Two-way setup**: on the other machine add a remote declaration naming a local workspace from this one.
  Each daemon exports only its own workspaces, so reciprocal imports do not repeat.

To import several workspaces from one machine, replace the single remote call above with a loop:

```ts
for (const name of ["docs", "tasks"]) {
  ctx.workspaces.remote(name, {
    machine: "build",
    origin: "https://build.example.org",
    tokenFile: "/run/secrets/build-token",
  });
}
```

### Mix local and remote workspaces in the sidebar

Clear the sidebar filter, then drag a workspace heading (long press on touch) or focus its
expand/collapse button and press **Alt+↑** or **Alt+↓**. For example, put **notes** between
**docs ↗ build** and **tasks ↗ build**. The importing daemon saves the order for all its windows,
including on other devices. This does not change the order on the peer. You cannot move a thread
between machines.

Creating, archiving, restoring or deleting a thread updates the sidebar as soon as the peer confirms
the change. Changes made in other windows can take until the next refresh to appear.

If a peer disconnects, you can still reorder its headings. The last known threads stay visible but
disabled until reconnection. After a cold start with the peer offline, only the workspace name is
available. There is no offline queue.

### Connection and trust

Use compatible daemons and an HTTPS root origin reachable from the local daemon. HTTP is for loopback only
(for example a local port forwarded through SSH). The absolute token file path is on the local daemon's
machine. Protect it like a password and reload the init after rotating it.

**Use only mutually trusted machines.** The token grants full access to the peer. The workspace name
selects what to show, not what clients are allowed to access. Peer widgets and window modules run in
the local page with the same privileges as local code. The local daemon handles authentication; the
window does not need a separate peer token. A client with a daemon's token can use that daemon's
configured connections to other machines, even when those imports are absent from the sidebar list.

Widget, file and image URLs use the same secret capability as on the peer, not the local session token.
Anyone who can reach the local daemon can send asset requests through it. Keep these URLs private
and restrict network access to the daemon.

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
