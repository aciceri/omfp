# Init files and `ctx`

A workspace declares its views, widgets, keys, jobs and agent tools in code, in its **init file**
`<workspace>/.omfp/init.ts`. The user's init file `~/.config/omfp-next/init.ts` has the same shape and runs first, in
every workspace. The daemon runs each in the workspace's host (a worker of its own) as a plugin whose declarations
last as long as the file is loaded.

```ts
// <workspace>/.omfp/init.ts
import type { Context } from "@omfp/daemon/workspace";

export default function apply(ctx: Context) {
  ctx.widgets.define("tests", "./widgets/tests/index.tsx");
  ctx.views.define("work", {
    title: "Work",
    layout: ["row", { sizes: [3, 1] },
      ["col", {}, "omfp:header", ["tabs", { id: "main" }, "omfp:chat"]],
      ["tabs", { id: "side" }, "omfp:workspace", ["tests", { command: "make test" }]]],
  });
  ctx.keys.bind("spc g w", "view.switch", "work");
  ctx.jobs.define("nightly", { schedule: "0 2 * * *", prompt: { text: "Summarize yesterday's commits." } });
  ctx.methods.define<{ name: string }>("hello", ({ name }) => `hello ${name}`);
  ctx.agents.context({ agentsFiles: "top-level", prompt: "Run the tests with `just test`." });
}
```

It default-exports `apply(ctx)` (or a plugin object `{ inject?, apply(ctx) }`) and may import
`@omfp/daemon/workspace` (types), other `@omfp/…` packages and relative files.

**Editing an init file does nothing by itself.** It runs again — every declaration of the old run undone first, its
whole import graph loaded fresh — when the workspace reloads it: `:reload-init` in the window, `workspaces.reload_init`
over the protocol (you: `omfp_call`). A failing file shows its error (`<file>:<line>:<column>: …`) and declares
nothing; the other file keeps its declarations. `workspaces.check` type-checks the files and loads them in a throwaway
host first, without touching what runs (omfp://docs/checking).

| `ctx.` | Declares | Topic |
| --- | --- | --- |
| `views.define(id, { title, layout })` | A view. The view with id `default` opens first, else the first by id. | views |
| `widgets.define(name, path)` | A widget: the module at `path` (relative to the declaring file), used by `name` in layouts. | widgets |
| `keys.bind(keys, command, ...args)`, `keys.bindIn(mode, …)` | A key binding. | keys |
| `jobs.define(name, spec)` | A declared job: by hand, on a schedule, or kept running. | jobs |
| `methods.define(name, handler)` | A method widgets call with `useMethod(name)` (or `workspace.call { workspaceId, method, params }`); `handler(params)` returns plain data. | sdk |
| `window.load(path)` | A module every window on the workspace runs. | window-modules |
| `agents.context({ agentsFiles, prompt? })` | Which `AGENTS.md` files agents load (`"top-level"`, the default: the workspace's top-level folders'; `"self"`: the workspace folder's own; or a list of files) and a prompt added to their system prompt. | agent-tools |
| `agents.tool(definition)` | A tool the workspace's agents call, run in the host. | agent-tools |
| `mcp.define(name, config)` | An MCP server (an `mcpServers` entry) for the workspace's threads and widgets. | agent-tools |
| `on("tool/before", hook)` | A hook asked before an agent's tool call. | agent-tools |
| `settings({ ui?, daemon?, agents? })` | Settings. | settings |
| `shell.slot(name, ref)` | Fills a slot of the window's shell (`left`, `main`, …) with a widget name or a module path. | |
| `omfp` | `{ workspaceId, path }` of the workspace (not a declaration). | |
| `call(method, params)` | Calls any protocol method (omfp://protocol/methods) as the workspace; rejects with the method's error `code` (`unauthorized` for methods only a window or an agent may call, `disposed` once the plugin is gone). | |

Every `define`/`bind`/`load` returns a function that undoes it early. Values cross to the daemon as plain data: a
function or a class instance in a view's layout fails the declaration.

The daemon also loads the user's init file once without a workspace, for its daemon-wide settings and key bindings:
there `ctx.omfp` and `ctx.call` do not exist, so a plugin that needs them declares `inject: ["omfp"]` and then loads
in workspaces only.

## Trying code live: `omfp_eval`

`omfp_eval { code, name? }` runs TypeScript in the same live host, as the body of a plugin with `ctx` in scope, and
returns what the code `return`s. A later eval with the same `name` replaces it and undoes its declarations. Evals
survive a reload of the init files, not a restart of the host: what should stay goes into `.omfp/init.ts`.

```ts
const thread = await ctx.call("threads.create", {
  workspace: { id: ctx.omfp.workspaceId },
  title: "Flaky tests",
  prompt: "Find which tests failed in the last three CI runs and why.",
});
await ctx.call("views.mount", { workspaceId: ctx.omfp.workspaceId, id: "ci", widget: "omfp:jobs" });
return thread.id;
```
