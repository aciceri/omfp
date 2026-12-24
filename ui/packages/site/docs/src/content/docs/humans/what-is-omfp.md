---
title: What omfp is
description: A local workspace with Pi built in. Run coding agents in parallel and give each workspace its own tools and views.
sidebar:
  order: 1
---

omfp is a local workspace with the [Pi coding agent](https://pi.dev) built in. Each conversation, or
**thread**, keeps its own session. You can also [use Codex, Claude Code or Antigravity](../concepts/harnesses/)
and [share new tasks across machines](../concepts/swarms/). Follow them from a browser or the
desktop app, or from a phone over a [private connection](../security/).

The [default flavor](../flavor/) starts with a chat and a side panel. Ask an agent to add a Git diff, or have it
build a React widget with buttons that act on your workspace. Save the widget and its actions in the workspace
and load them from `.omfp/init.ts` if you want to use them again.

![A conversation adding an RSS feed to a blog, beside its open GitHub issues and the uncommitted changes](../../../../../public/carousel/01-blog.webp)

- **Agents reshape the UI live.** Ask for a test dashboard or a deploy button and it appears; the built-in widgets are
  written the same way, so agents can change those too.
- **Agents run in parallel.** Every thread keeps working when you close the window; pick it up from another device.
- **Workspaces are directories.** Repositories, notes and the workspace's views, widgets, jobs and keys (declared in
  `.omfp/init.ts`) live together as ordinary files.
- **Agents on a schedule.** A workspace declares jobs: commands or prompts run by hand, on a schedule or as services.
- **One daemon, many windows.** The daemon keeps the work running; open as many windows as you like.
- **Emacs at heart.** You change omfp from inside it, while it runs: no rebuilds.

For Pi, [sign in or set an API key](../first-run/#logging-in). Codex, Claude Code and Antigravity use their own sign-ins.
The project is pre-1.0: see the [changelog](https://github.com/aciceri/omfp/blob/master/CHANGELOG.md).

Next: [install it](../install/), then [run it the first time](../first-run/).

*AI-assisted harness updates by OpenAI Codex (GPT-6). Reasoning effort unavailable.*
