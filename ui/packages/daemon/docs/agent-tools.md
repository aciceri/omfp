# Agent tools and hooks from init files

## `ctx.agents.tool`: a tool of the workspace

The tool's code runs in the workspace's host, beside the init file that declares it:

```ts
ctx.agents.tool({
  name: "deploy_status",
  label: "Deploy status",
  description: "The state of the latest deploy of `env`, and a chart of its error rate.",
  parameters: { type: "object", properties: { env: { type: "string", enum: ["staging", "prod"] } }, required: ["env"] },
  readOnly: true,
  async run({ env }, { signal, update }) {
    update({ content: [{ type: "text", text: `asking ${env}…` }] });
    const response = await fetch(`https://deploy.example/${env}`, { signal });
    const { state, chart } = (await response.json()) as { state: string; chart: string };
    return { content: [{ type: "text", text: state }, { type: "image", data: chart, mimeType: "image/png" }] };
  },
});
```

| Field | What it is |
| --- | --- |
| `name` | What the model calls: letters, digits, `_`, `-`, at most 64. A built-in tool's name (`bash`, `read`, `omfp_call`, `task`, …) or an MCP tool's (`mcp__…`) fails the declaration. |
| `label` | How the windows name its calls (default: `name`). |
| `description`, `parameters` | What the model reads; `parameters` is a JSON Schema (a TypeBox `Type.Object(…)` is one). |
| `readOnly` | `true` when it changes nothing: it then runs without asking in every approval mode; other tools ask outside `yolo`. A function `(args) => boolean` decides per call, run in the workspace's host before each call outside `yolo` (a throw counts as `false`), e.g. `readOnly: ({ action }) => action === "status"`. |
| `run(args, call)` | `call` = `{ threadId, toolCallId, signal, update(partial) }`. Returns `{ content: [{ type: "text", text } \| { type: "image", data, mimeType }], details? }` (`data` base64), or throws: the model reads the message. `signal` aborts when the user stops the turn or the declaration goes. |

A thread reads its workspace's tools when its pi session starts: a tool declared or removed later reaches a running
thread once it is idle, by restarting its session. A call has no deadline of its own.

## `ctx.agents.searchProvider`: a fallback for `web_search`

`web_search` tries the thread model's hosted search when supported, then a small catalog model of a configured
hosted provider (currently Anthropic). Each hosted request sends the query, not the thread transcript, using
that provider's own credentials. The result names the provider and model that served it.

Declare a search engine in an init file, plugin or eval. It adds no new tool and does not replace `web_search`:

```ts
ctx.agents.searchProvider("example-search", {
  description: "Search the example documentation.",
  async search(query, { signal }) {
    const url = new URL("https://search.example/api");
    url.searchParams.set("q", query);
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error("search request failed");
    const { sources } = (await response.json()) as { sources: { title: string; url: string }[] };
    return { sources };
  },
});
```

Names use 1–64 letters, digits, `_` or `-`. After hosted search candidates, `web_search` tries the live declarations
in order (user init, workspace init, then evals). Declaring a name again replaces its provider in place; disposing
the declaration restores the previous one, if any. Changes apply on the next search without restarting the thread.

`search(query, { threadId, toolCallId, signal })` runs in the workspace host. Return `{ answer?, sources }`
(`SearchProviderResult` in `@omfp/daemon/workspace`). Each source has `title`, an
HTTP(S) `url`, and optional `snippet` and `publishedDate`. An empty `sources` array is valid when there were no
matches. The first valid result wins; a throw, rejection or invalid answer tries the next provider. Failure
notes name the candidate without including its error text. Stopping the turn or thread aborts the search.
Disposing a provider aborts its pending attempts; always pass `signal` to requests your provider makes.

## The browser plugin

`@omfp/browser` gives the workspace's agents a Chromium driven over the DevTools protocol:

```ts
import browser from "@omfp/browser";

export default (ctx) => {
  ctx.plugin(browser, { headless: true });
};
```

It declares the tool `browser` with actions `open { url }`, `navigate { url }`, `tabs`, `close`, `click { selector |
text }`, `type { selector, text }`, `press { key }`, `scroll { dy | selector }`, `evaluate { js }`, `screenshot` and
`wait { selector | ms }`, on the current tab or `tab`. Results give the page's URL, title, headings, links, controls and
text, so a screenshot is rarely needed. The widget `browser` shows the tabs live
(`views.mount { id: "browser", widget: "browser" }`); the method `browser.tabs` lists them. `tabs`, `screenshot`,
`wait` and `scroll` run without asking in every approval mode; the other actions (`evaluate` included: a script can
change the page, and `open`/`navigate` can act or carry data out) ask outside `yolo`. `readOnlyActions` changes that
list, e.g. `ctx.plugin(browser, { readOnlyActions: ["tabs", "screenshot", "wait", "scroll", "open", "navigate"] })`.

One Chromium per workspace starts at the first call, shared by its agents, and ends with the plugin (reload, host
stop, daemon stop). Options: `executable` (default: `chromium`, `chromium-browser` or `google-chrome` from `PATH`;
without one the plugin declares nothing and logs why), `headless` (default `true`), `args`, and `connect`
(`"http://127.0.0.1:9222"` or a `ws://…` endpoint) to attach to a running Chromium or CEF, which it then never stops.

## MCP servers

`ctx.mcp.define(name, config)` declares an MCP server with an `mcpServers` entry: `{ command, args?, env?, cwd? }`
(stdio) or `{ url, headers? }` (HTTP). The workspace's `.pi/mcp.json`, `mcp.json` and `.mcp.json` declare servers too,
and win on the same name. Threads restart to load a changed server once idle; `omfp:mcp` shows them; widgets call
them with `useMcp` (omfp://docs/sdk).

Leave `protocol` unset (or set it to `"auto"`) for compatibility: Pi starts with `initialize` and tries stateless
`server/discover` if the server rejects it. For a server known to support stateless MCP, set
`protocol: "2026-07-28"` in its `mcpServers` entry or `ctx.mcp.define` config to skip `initialize`:

```ts
ctx.mcp.define("notes", { url: "https://notes.example/mcp", protocol: "2026-07-28" });
```

This selects how Pi talks to that server; it does not change `mcp.call`, the thread's status, or how the daemon and
threads share OAuth credentials. JSON config files can also use Pi's `$schema` URL,
`https://pi.dev/schemas/mcp.schema.json`, for editor validation.

To know whether a server starts, `omfp_call mcp.test { workspaceId, name? }` starts it from the daemon (no thread
needed), lists its tools and stops it: each tested server is `connected` with `toolNames`, or `failed` with the error
and the end of a stdio server's stderr (`timeoutSeconds`, default the entry's `timeout`, else 60).
`thread.mcp_servers` reports what a running thread's session made of them: `connecting`, `connected` with the tool
count, or `failed`. A server whose connection drops is reconnected by the thread on its own, after 1 s, then waits
doubling up to 30 s: `failed` with the error between attempts, `connecting` during one.

## Before a tool call: `tool/before`

```ts
ctx.on("tool/before", ({ tool, args }) =>
  tool === "bash" && /git push --force/.test(JSON.stringify(args)) ? { ask: "Force push?" } : undefined,
);
```

A hook answers `"allow"`, `"deny"`, `{ ask: question }` or `undefined` (no decision). Hooks run in registration order
(the user's init file first); the first decision wins.

## What agents load: `ctx.agents.context`

`ctx.agents.context({ agentsFiles?, prompt? })`: `agentsFiles` is `"self"` (the default: the workspace folder's
`AGENTS.md` only) or a list of more files; a file whose content another loaded file has is left out. The repositories
and folders of a workspace keep their own `AGENTS.md`: agents are told to read it before working there, so a workspace
holding many of them does not carry them all in every prompt.
`prompt` is added to the agents' system prompt. Both apply from the agents' next turn. Unnamed declarations
replace the prior unnamed declaration.

Use `ctx.agents.context({ prompt }, "plugin-name")` to contribute guidance without replacing the unnamed context.
Named declarations take a non-blank name and a prompt only. Named prompts come in first-declaration order; reusing
one name replaces its contribution in place. These prompts precede the effective unnamed prompt. Only the unnamed
declaration controls `agentsFiles`.

## Subagents: budget, effort, steering

`task { tasks: [{ task, name?, agent?, model?, interactive?, budget?, effort? }] }`. `budget` softly caps a
subagent's model requests: at the cap it is told once to wrap up, at 1.5× it is stopped and its result says so (the
shares are the workspace's `agents.subagents`, omfp://docs/settings). `effort` (`off`, `minimal`, `low`, `medium`,
`high`, `xhigh`, `max`) overrides the inherited thinking level and is clamped to what the child's model supports.
The `task` card shows budget progress and the requested effort. Steer a running subagent with
`omfp_call thread.steer { threadId, text }`; read its transcript with `read thread://<id>` and any background job by
id (yours by name too) with `read job://<id-or-name>` (omfp://docs/jobs).

Each subagent's result reaches you as a message when it ends, also after your turn ended: once nothing else is left,
end your turn rather than call `task_wait` (or `job_wait`) to stay busy. Open todo items waiting on running subagents
or background jobs get no "continue working" reminder. Call `task_wait` only when your very next step needs a result.

## Codemode discovery

In a `codemode` script, `return await api("omfp_call")` shows the tool's signature without running the tool.
See [Pi's discovery syntax](https://github.com/earendil-works/pi/blob/v1.11.0/packages/coding-agent/docs/codemode.md#find-tools).

A script can start while MCP servers are connecting. A call or lookup that names a pending server waits for that
server's tools, including with the default `direct` exposure. Unrelated calls and lookups do not wait. Pi extensions
that register tools late must use `pi.registerPendingNamespace()` rather than inspecting `reachesTools` on the
Codemode tool.

## Threads without tools: `threads.create { tools }`

`threads.create { workspace, prompt, tools }` limits the new thread's agent to the tools named, as the model sees them:
pi registers no other, so neither the model, a `codemode` script nor an extension reaches one. Names are exact (no
`*`, no `+`/`-`): the thread's own tools (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, `codemode`,
`omfp_call`, `omfp_eval`, `task`, `ask`, …), the workspace's `ctx.agents.tool` tools, or `mcp__<server>__<tool>`
(only those servers connect); an unknown name is `bad_request`. Leave it out for every tool.

- `tools: []`: no tool at all. The system prompt says so and carries no omfp conventions, skills or `AGENTS.md`: for
  reading untrusted text (web pages, issue comments, messages) where an injected instruction must not be able to do
  anything.
- A non-empty list keeps the `AGENTS.md` files; the omfp conventions come only with `omfp_call`, the agent kinds
  only with `task`. A list with `omfp_call`, `omfp_eval`, `bash` or `codemode` is no sandbox.
- Restricted threads load no pi extensions of their own folders. The list is fixed: restarts keep it, forks copy it,
  a child gets only the tools of its own list its parent has. `ThreadSummary.tools` shows it.
- Without `bash` in the list, a `!command` sent to the thread is a plain message and `thread.bash` is `unauthorized`.

```ts
const { id } = await ctx.call("threads.create", {
  workspace: { id: ctx.omfp.workspaceId },
  title: "Page summary",
  prompt: `Describe this page in three lines:\n\n${page}`,
  tools: [],
});
// Wait for its answer: omfp_thread_wait { threadId: id }, or follow the `thread/<id>` topic.
```

## Disposable threads: `threads.create { ephemeral: true }`

A thread a script or a job makes for one run can be disposable: `threads.create { …, ephemeral: true }` deletes it,
with its session, once a run of its agent settled and nothing waits for it. A dialog or card waiting for the user,
a background job its agent started or a child that still runs keeps it until a later run settled without them. The
left column does not list it unless it needs the user; `ThreadSummary.ephemeral` marks it. Read its answer before it
goes: follow the `thread/<id>` topic, or wait with `omfp_thread_wait { threadId }`, which answers before the thread
is deleted. A prompt job takes `ephemeral: true` too (not with `thread: "reuse"`).

```ts
await ctx.call("threads.create", {
  workspace: { id: ctx.omfp.workspaceId },
  prompt: "Tidy the notes folder and say what you moved.",
  ephemeral: true,
});
```
