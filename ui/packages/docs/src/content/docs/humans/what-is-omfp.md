---
title: What omfp is
description: A browser, phone and desktop app for the pi coding agent, whose interface agents reshape around the work.
sidebar:
  order: 1
---

omfp is an app for the [pi](https://pi.dev) coding agent. Each conversation, a **thread**, is its own pi session
running in the background on a local daemon; you follow and steer them from a browser, a phone or the desktop app.
Around the chat, everything is made of React **widgets** that agents add, change and arrange while you work.

![A conversation adding an RSS feed to a blog, beside its open GitHub issues and the uncommitted changes](../../../../../site/public/carousel/01-blog.webp)

- **Agents reshape the UI live.** Ask for a test dashboard or a deploy button and it appears; the built-in widgets are
  written the same way, so agents can change those too.
- **Agents run in parallel.** Every thread keeps working when you close the window; pick it up from another device.
- **Workspaces are directories.** Repositories, notes and the workspace's views, widgets, jobs and keys (declared in
  `.omfp/init.ts`) live together as ordinary files.
- **Agents on a schedule.** A workspace declares jobs: commands or prompts run by hand, on a schedule or as services.
- **One daemon, many windows.** The daemon keeps the work running; open as many windows as you like.
- **Emacs at heart.** You change omfp from inside it, while it runs: no rebuilds.

omfp has no provider code of its own: pi talks to the models, so a ChatGPT or Claude plan or any API key pi supports
works. It is pre-1.0 and changes fast: see the [changelog](https://github.com/aciceri/omfp/blob/master/CHANGELOG.md).

Next: [install it](../install/), then [run it the first time](../first-run/).
