---
title: Approvals
description: Each thread's approval mode and the workspace's tool/before hooks decide whether a tool call asks first.
sidebar:
  order: 5
---

Before every tool call, the thread's host asks the kernel what to do. Two things decide:

1. The workspace's **`tool/before` hooks**, in its init files: the first answer wins. `deny` blocks the call;
   `{ ask }` asks the user that question. `allow` or no answer defers to the thread's mode. A failing hook or a
   workspace host that cannot answer blocks the call.
2. The thread's **approval mode** applies when the hooks defer. Built-in reads and searches, and certain other
   tools and methods, do not prompt at this stage; see the [agent tools reference](../../../agents/agent-tools/).
   For calls the mode checks:

| Mode | File edits (`edit`, `write`) | Everything else (shell, jobs, evals, MCP tools, …) |
| --- | --- | --- |
| `yolo` (default) | run | run |
| `write` | run | ask |
| `always-ask` | ask | ask |
| `always-ask-cached` | ask, with a session allowance | ask, with a session allowance |

The question shows what the call does: the command, the file's path or the code, and for a protocol call its method
and params. Calls that start a process or run code to answer ask too, `mcp.test` or a card with its own code for
instance.

A session allowance covers one tool (one method for `omfp_call`) for the life of the thread host, or until you
change the mode. It does not override workspace hooks.

```mermaid
flowchart LR
  call["Tool call"] --> hooks{"tool/before hooks"}
  hooks -->|deny| blocked["Blocked: the agent reads why"]
  hooks -->|ask| card["Question card in the window"]
  hooks -->|allow or no answer| mode{"Approval mode"}
  mode -->|runs| run["Runs"]
  mode -->|asks| card
  card -->|allowed| run
  card -->|denied| blocked
```

A hook that asks before a force push:

```ts
ctx.on("tool/before", ({ tool, args }) =>
  tool === "bash" && /git push --force/.test(JSON.stringify(args)) ? { ask: "Force push?" } : undefined,
);
```

`:approvals` shows the selected thread's mode and `:approvals write` sets it; only a window can change it, so agents
cannot loosen their own approvals. Questions show as cards in the windows following the thread; a subagent inherits
its parent's mode. These controls are not a sandbox: they gate the agent's tool calls, not what an approved shell
command can do or what a client with the daemon's token can do.
