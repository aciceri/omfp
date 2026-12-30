---
title: Flavor
description: omfp's minimal core and the default flavor, the package of plugins the starter init.ts loads.
sidebar:
  order: 6
---

omfp is split in two. The [core](../core/) is the kernel, the hosts, the agent tools and a minimal window: the chat
(the thread's header over the conversation), opened files, the `:` command line and a handful of keys (`:`, `?`, `i`,
`Esc`, `Ctrl-c`). Everything opinionated lives in the **default flavor**, `@omfp/flavor`: a cordis plugin your init
file loads, which you can keep, configure part by part, or replace with your own.

## The starter init file

On its first run the daemon writes `~/.config/omfp/init.ts` (unless `--user-init` names another file):

```ts
import type { Context } from "@omfp/daemon/workspace";
import browser from "@omfp/browser";
import flavor from "@omfp/flavor";

export default (ctx: Context) => {
  ctx.plugin(flavor);
  ctx.plugin(browser);
};
```

The file is yours from then on: the daemon never writes it again. Drop the `flavor` line and the window is the core
alone, with a "No flavor loaded" hint saying how to bring it back. Run `:reload-init` after editing it.

## Other machines in the sidebar (experimental)

Add the named import and the plugin to your **user** init, alongside the default flavor:

```ts
import flavor, { remotesPlugin } from "@omfp/flavor";
import type { Context } from "@omfp/daemon/workspace";

export default (ctx: Context) => {
  ctx.plugin(flavor);
  ctx.plugin(remotesPlugin, {
    build: { origin: "https://build.example.org", tokenFile: "/run/secrets/build-token" },
  });
};
```

Use a root URL reachable from **both** this daemon and the browser. Use HTTPS or a protected tunnel.
The file on this machine contains the other daemon's access token, not a read-only key. Protect it like a
password and connect only machines you trust: every window on this daemon can see the names and titles.
Reload the user init after changing the file. The browser signs in separately on first use.

For a two-way setup, configure the other machine with this one's URL and token file too. Each subscribes
only to the other's own index, never to its list of peers. Under **+ workspace**, expand ↗ and the machine
name to see its workspaces and unarchived threads. Links open a new browser tab or window with that
machine's theme and tools. The desktop uses the system browser. The sidebar refreshes every two seconds;
offline means the local daemon has no live index for that peer. The last list stays visible without links
until reconnection or a user-host restart. No prompts are queued or forwarded.

## What the flavor adds

The default flavor adds the usual workspace layout and leader keys, the Crush look, and widgets such as the terminal
and changes panel. It also adds read-only Markdown, CSV/TSV and JSON/JSONC/YAML previews. Set `fileViewers: false`
to open these as source without disabling editing, diffs or binary viewers. The flavor also extends what agents can read: ask one to summarize `issue://42` or to show the rows in
`shop.sqlite:users`.

See the [flavor reference](../../agents/flavor/) for its parts, options and defaults, or the
[built-in widget reference](../../agents/builtins/) for the available widgets. Agents can open the same references
at `omfp://docs/flavor` and `omfp://docs/builtins`.

## Configuring it

Every part is an option: `false` leaves it out, an object configures it.

```ts
ctx.plugin(flavor, {
  web: { private: false },                    // refuse localhost and private networks
  github: { hosts: ["github.com", "ghe.example.com"] },
  readers: { pdf: false, sqlite: { rows: 50 } }, // no PDF reader; 50 rows a page
  widgets: { exclude: ["terminal"] },
  layout: { slots: { phoneBar: false } },
  keys: false,                                // only the core's keys
});
```

What you declare after `ctx.plugin(flavor)` wins: `ctx.settings({ ui: { theme: "nord" } })`, `ctx.keys.bind(…)` on
the same keys, your own `default` view, `ctx.shell.slot("left", "./widgets/my-column")`. A workspace's own
`.omfp/init.ts` wins over yours for its views and widgets.

Each part is also exported as a plugin of its own (`layoutPlugin`, `keysPlugin`, `settingsPlugin`, `widgetsPlugin`,
`fileViewersPlugin`, `webPlugin`, `githubPlugin`, `readersPlugin`), so a flavor of your own can load just the ones it wants:

```ts
import { keysPlugin, webPlugin } from "@omfp/flavor";

export default (ctx) => {
  ctx.plugin(keysPlugin);
  ctx.plugin(webPlugin, { timeoutMs: 10_000 });
};
```

## Changing a widget

`:widget copy omfp:todos` copies the flavor's todos widget into the workspace's `.omfp/widgets/todos/` and loads
it live. To keep it through `:reload-init`, declare the copy under the same name in the workspace's `.omfp/init.ts`:
`ctx.widgets.define("todos", "./widgets/todos/index.ts")`.
