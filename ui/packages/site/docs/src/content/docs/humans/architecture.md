---
title: Architecture
description: One daemon, a small kernel supervising workers for threads and workspaces, and windows over WebSocket.
sidebar:
  order: 4
---

Each machine runs a **daemon** (TypeScript on Bun). You can connect several **windows** over WebSocket,
including a web browser, a phone and the Electron desktop app. The daemon owns the work between turns.
A second window on the same thread uses the same session. For a [handoff](../concepts/continuing-a-chat/),
the receiving daemon holds a draft until a window chooses an account and starts a new thread.
Separately, a daemon can send a task to [an enrolled worker](../concepts/swarms/) and receive its result.

```mermaid
flowchart LR
  subgraph windows["Windows"]
    browser["Browser"]
    phone["Phone"]
    desktop["Desktop app (Electron)"]
  end
  subgraph daemon["Daemon (Bun)"]
    kernel["Kernel<br/>protocol · store · supervisor"]
    user["User host<br/>your init.ts"]
    subgraph ws["per workspace"]
      workspace["Workspace host<br/>.omfp/init.ts · evals · jobs"]
    end
    subgraph th["per thread"]
      thread1["Thread host<br/>Pi SDK"]
      thread2["Thread host<br/>Codex, Claude Code or Antigravity"]
    end
  end
  browser & phone & desktop <-->|WebSocket| kernel
  kernel <--> user
  kernel <--> workspace
  kernel <--> thread1
  kernel <--> thread2
```

## The kernel

The kernel runs on the daemon's main thread. It serves the protocol (methods and subscribable topics), routes each
call to the feature that owns it, keeps the store (SQLite, in the data directory) and supervises the **hosts**. It
knows threads, workspaces, jobs, approvals and windows, but runs no agent and no user code itself.

## Supervised hosts

Hosts are Bun workers. The kernel checks their heartbeat and gives every call a deadline. After a
failure the supervisor can replace a worker within its restart budget. A fresh worker checks its
assignment again before resuming the saved session.

- **Thread host**. For each running thread a worker holds the connection to its
  [harness](../concepts/harnesses/). Pi runs inside that worker. Codex uses app-server, Claude
  Code uses the Agent SDK and Antigravity uses ACP through the installed CLI. Each harness resumes its own session and reports activity in a common form.
  See [Adding a harness](../concepts/adapters/) for the contract and tests.
- **Workspace host**, one per workspace: loads the user's init file, then the workspace's `.omfp/init.ts`, as cordis
  plugins; runs the agents' live evals, the declared jobs' code, the tools and methods the init files declare. A
  restart runs the init files again.
- **User host**, one per daemon: loads the user's init file alone, for the settings and keys that apply before any
  workspace exists.

## A prompt, end to end

```mermaid
sequenceDiagram
  participant W as Window
  participant K as Kernel
  participant T as Thread host
  W->>K: thread.prompt
  K->>T: start the host if needed, pass the prompt
  T-->>K: accepted
  K-->>W: accepted
  loop while the agent works
    T-->>K: Agent activity (text, tool calls, results)
    K-->>W: thread/<id> topic: every window watching the thread
  end
```

A thread's visible state is derived from its stream of agent activity by one reducer (`@omfp/core`), the same in every
window, so a phone and a laptop show the same conversation. Closing every window stops nothing: threads, jobs and
workspaces keep running in the daemon.

*AI-assisted harness updates by OpenAI Codex (GPT-6). Reasoning effort unavailable.*
