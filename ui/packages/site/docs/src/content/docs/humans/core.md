---
title: The core
description: The shared daemon, the minimal window and where to find the agent and protocol references.
sidebar:
  order: 5
---

The core is the [daemon and its hosts](../architecture/), the tools omfp adds to pi, and a minimal window for chat
and open files. The [default flavor](../flavor/) builds on it with the usual layout, keys, widgets and file readers.

- [Agent tools](../../agents/agent-tools/) explains what agents can do. For example, an agent can start a build with
  `job_start` and keep working while it runs, or use `omfp_card` to show a one-off result in the chat.
- The [protocol catalogue](../../agents/protocol/) lists the daemon's methods and their parameters. Agents call them
  through `omfp_call`.
- [URI schemes](../../agents/uris/) and [file readers](../../agents/readers/) explain what `read` accepts. For example,
  `local://plan.md` is a plan shared with subagents, and with the default flavor `package.json:.dependencies`
  shows just the dependencies.
