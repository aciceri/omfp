---
title: Workspaces and threads
description: A workspace holds the project. Each thread keeps its own conversation, harness and history.
sidebar:
  order: 1
---

A **workspace** is a directory: every visible directory in the workspaces root (`~/.omfp`), plus each
`--workspace <dir>`. It holds whatever the work needs (repositories, notes, skills) and, in
`.omfp/init.ts`, what omfp looks like and does there. Threads normally run there. Checked Git delivery gives each task a separate worktree.

A **thread** is one conversation. It runs in its own host with the selected
[harness and account](../harnesses/). Pi, Codex, Claude Code and Antigravity each keep their own session.
Threads keep working when no window is open; the left column shows which are running, waiting for you, failed or
unread.

## Child threads

In an ordinary Pi thread, the agent delegates with `task`. Each task becomes a **child thread** nested under its parent, running in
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

In a [swarm](../swarms/), a waiting parent releases its slot. The daemon owns task delivery. Use
**Send guidance** for an open task. A read-only child can still change files. The label describes
who can send input through the window.

## MCP servers

A workspace's MCP servers come from its `.pi/mcp.json` (pi's project file), its `mcp.json`, its `.mcp.json` (Claude
Code's) and the servers its init files declare (`ctx.mcp.define`), then `<data>/pi-agent/mcp.json` for every
workspace; the first source naming a server wins. Pi threads get their tools as `mcp__<server>__<tool>`; widgets call
them through the daemon (`useMcp`, `useMcpTool`), with no thread running. The daemon keeps their OAuth logins in
`<data>/pi-agent/mcp-auth.json`; the `omfp:mcp` widget shows the servers and what a thread's session made of them.

*AI-assisted harness updates by OpenAI Codex (GPT-6). Reasoning effort unavailable.*
