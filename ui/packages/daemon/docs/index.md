# omfp docs

Read-only `omfp://` pages for agents; read them with `read` (`offset`/`limit` page a long one). Read only the topic you
need.

- omfp://docs/init — init files (`.omfp/init.ts`) and what `ctx` declares; reloading; `omfp_eval`.
- omfp://docs/views — views and layouts, the `main`/`side` slots, `instance`, live changes, `views.mount` and panels.
- omfp://docs/builtins — the built-in widgets (`omfp:chat`, `omfp:file`, `omfp:web`, `omfp:terminal`, …) and their props.
- omfp://docs/widgets — writing a widget: files, allowed imports, styling, state, the rules it must follow.
- omfp://docs/sdk — `omfp/sdk`: every hook and window key a widget uses.
- omfp://docs/kit — `omfp/kit`: every component, and the kit replacement of each native form control.
- omfp://docs/cards — `omfp_card`: a widget drawn in the chat for one moment, and waiting for the user's answer.
- omfp://docs/jobs — declared jobs (`ctx.jobs.define`) vs a widget's commands (`useJob`) vs your background commands.
- omfp://docs/keys — key bindings, modes, command ids, `useCommand`, context menu items.
- omfp://docs/window-modules — `ctx.window.load`: code every window runs (`InitApi`: commands, binds, views, events).
- omfp://docs/settings — `ctx.settings`, `:set`, themes and skins.
- omfp://docs/agent-tools — tools for agents from init files (`ctx.agents.tool`), the browser plugin, MCP servers,
  `tool/before` hooks.
- omfp://docs/notifications — telling the user something: `agents.notify`, `useNotify`, push.
- omfp://docs/window — the user's window: left column, mode line, tabs, `:` commands, composer, logging in.
- omfp://docs/checking — checking your widgets, init files and views in the user's window, phones included.
- omfp://docs/troubleshooting — symptoms and their causes.
- omfp://keymap — the window's default keys and built-in commands.
- omfp://schemas/views.json — the JSON Schema of a workspace's views manifest (the `views/<id>` topic, `views.set`).
- omfp://widgets/builtin — the built-in widgets; `omfp://widgets/builtin/<name>[/<path>]` their sources.
- omfp://protocol/methods — the protocol methods `omfp_call` accepts; `omfp://protocol/methods/<name>` one's types.

`read` also takes two schemes of your own:

- `thread://<id>`: a thread's transcript as text (a header, then one `[role]` paragraph per message, each tool call
  one `[tool] name arg → result` line), paged with `offset`/`limit`; bare `thread://` lists your child threads. It
  never starts the thread's host. Read-only: write, edit, grep, find and ls refuse it.
- `local://<name>`: this thread's shared artifacts folder (plans, notes, reports), shared with your subagents; read,
  write, edit and search it like files; bare `local://` lists it.
