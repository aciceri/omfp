---
title: Views and widgets
description: The window is a view, a layout of React widgets; agents mount widgets live or draw cards in the chat.
sidebar:
  order: 3
---

The window shows one **view** at a time: a layout of rows, columns and tabs whose cells are **widgets**, React
components. The chat itself is a widget (`omfp:chat`), like every other built-in, so a workspace can replace any of
them; their sources are readable at `omfp://widgets/builtin`.

```mermaid
flowchart TB
  view["View 'review'"] --> row["row"]
  row --> tabs["tabs (main)"]
  row --> side["tabs (side)"]
  tabs --> chat["omfp:chat"]
  side --> tests["tests (the workspace's widget)"]
  side --> mount["mounted by an agent"]
```

![A pull request review widget with grouped diffs and CI, beside the agent's review in the chat](../../../../../../public/carousel/03-pr-review.webp)

## Open a view on its own

A dashboard or browser view can open without a conversation. Use `:app-standalone` on the view, or run
`omfp desktop --workspace <workspace> --view <id> --standalone`. You can bookmark or install the browser app at
`/app/<workspace-id>/<view>?standalone=1`. The window shows only the view and keeps its own selected
tabs; `:` still opens the command line over it. Unlike `:app` and `:app-full`, this mode neither opens a draft nor needs an agent model.

## Three ways a widget appears

- **Declared** in an init file (`ctx.widgets.define`, `ctx.views.define`): part of the workspace until the file
  changes. A widget reloads as soon as one of its files changes, and shows its error in its place.
- **Mounted** by an agent (`views.mount` through `omfp_call`), or added from the window (`:widget add`): a live change
  every window shows at once. Live changes survive a daemon restart if the declared layout has not changed;
  `:view-reset` or `:reload-init` clears them.
- **Drawn in the chat** as a card (`omfp_card`), for one moment of the conversation: a chart of a result, a terminal,
  a question with its own controls the agent waits for.

With several views the mode line shows them as tabs; `Space v` picks one, `:view <id>` switches. Widgets read and
change the workspace through `omfp/sdk` (files, jobs, MCP tools, terminals, the workspace's own methods) and draw
with `omfp/kit`, the components the window itself is made of.
