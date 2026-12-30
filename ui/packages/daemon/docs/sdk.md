# `omfp/sdk`

Hooks over the daemon for widgets and window modules. Types come with the module; the protocol methods are at
omfp://protocol/methods.

AI-assisted updates to draft state by OpenAI Codex (GPT-6). Reasoning effort unavailable.

## The widget and its state

| Export | What it gives |
| --- | --- |
| `useWidget()` | `{ instance, reference, workspaceId }` of the calling widget. |
| `useStored(key, initial)` | `[value, set, loaded]`: JSON state per workspace, instance and key, shared live by every window, kept across restarts. `set(next \| (prev) => next)`; `set(null)` deletes the key; `loaded` is `false` until it arrived (`value` is then `initial`). |
| `useAnswer()` | The chat card's answer: `{ state, value, submit(value), cancel() }` (omfp://docs/cards). |
| `useCommand(command)` | Registers a `:` command while mounted (omfp://docs/keys). |
| `useContextMenu({ on, items })` | Adds context menu items while mounted (omfp://docs/keys). |
| `SCOPE_ATTRIBUTE` | `"data-omfp-scope"`: put it on your root to own the commands registered with that `scope`. |

## Calling the daemon

| Export | What it gives |
| --- | --- |
| `useCall()` | `call(method, params)`: any protocol method. |
| `useCall(method, params)` | `{ data, error, refreshing, refresh }`: calls on mount, when `params` change (compared as JSON) and on `refresh()`; `params` `null` calls nothing. A remount shows the last result at once with `refreshing: true`; a failure keeps `data` and sets `error`. |
| `useMethod(name)` | A function calling the workspace method `name` that the init file defines (`ctx.methods.define`). |
| `useJob(command, { key? })` | A command the daemon runs for this widget instance (omfp://docs/jobs). |
| `useJobs(workspaceId?)` | `{ jobs, error, loaded, run(name), kill(name), enable(name, enabled) }`: the workspace's declared jobs, live. |
| `useTerminal(command, { cwd?, cols?, rows?, key? })` | `{ id, state, status, refreshing, runs, input(data), resize(cols, rows), screen(options?), kill() }`: an interactive PTY session followed by every window (omfp://docs/jobs). |
| `useToolRun(toolCallId \| { match, threadId? })` | A tool run of the selected thread (or the latest whose command matches): `{ toolCallId, toolName, status, output, lines, isError }`. |
| `useMcp(server, { workspaceId? })` | `{ tools, error, refreshing, refresh, call(tool, args?) }` of the workspace's MCP server. |
| `useMcpTool(server, tool, args, { workspaceId? })` | `useCall("mcp.call", …)`: `{ data, error, refreshing, refresh }`; `args` `null` calls nothing. |
| `mcpText(result)` | The text blocks of an MCP result, joined with newlines. |
| `useFile(path, { follow? })` | `{ status, file, error, refreshing, reload, save }`: a file of the workspace (`status`: `loading`, `ready`, `missing`, `error`), checked every 2 s unless `follow: false`. A path outside the folder is read-only. `save(content, expectedHash?)` resolves `{ ok: true, file }` or `{ ok: false, conflict, error }`. |
| `useFileUrl(path)` | A URL of the file's raw bytes for `<img>`, `<video>`, `<audio>`, `fetch`: any size, byte ranges; `?v=<hash>` reloads it, `?rev=base` gives the provider's base version. Never print or send it out of the window. |
| `uploadFile(host, workspaceId, file)` | Keeps a `File` of any kind on the daemon's machine for an agent and resolves `{ name, path, size }`; put `path` in a message. Rejects with a sentence for the user. |
| `parseYaml(text)` | `Promise<{ ok: true, documents } \| { ok: false, message, line, column }>`. |

## Choosing and following a harness

For a button that compacts a thread, call `useSupports("thread.compact", threadId)`. Its second argument checks the operations the current agent offers. Use the one-argument form for a daemon method such as `swarms.start`. Outside React, `supports(host, method, threadId?)` performs the same check. A legacy daemon can omit the agent's list. The daemon still makes the decision at call time.

| Export | What it gives |
| --- | --- |
| `decodeHarnesses(value)` | Reads local profiles from `harnesses.list` and remote ones from `swarms.offers`. Show the machine, account, access, tool policy and any reported busy state. A remote offer is valid only for a full swarm. For checked delivery it must also carry `staging: true`. Explain that Git history travels through the configured repository. |
| `handoffThreadId(value, request, expected)` | Returns the new thread ID only when the handoff reply matches the source, workspace and destination. Pass the selected profile identity, or `undefined` for Pi. An unconfirmed reply can still mean a thread started. Check the thread list before trying again. |
| `readTargets(value)` | Reads the branches returned by `swarms.targets`. A target authorises a checked push when the user explicitly includes it in the plan. |
| `swarmRequestId()` | A fresh ID for a new plan. Keep it with that plan if the acknowledgement gets lost. |
| `readPlan(value)` | Parses a proposed run, including access, pool, task graph and limits. For checked delivery, optional `repairOn` names a selected local account for one repair attempt. Omit it to stop on a merge conflict or failed check. |
| `readSwarmList(value)` | Reads the recent summaries in a page of `swarms.list`. |
| `readStartedSwarm(value, plan, options)` | Checks a launch reply against the requested plan and the local and remote profiles from `decodeHarnesses`. A retry may include later children. An unconfirmed run may have started. Keep its request ID. |
| `readSwarm(value, scope?)` | Reads a run. Pass `{ workspaceId, runId }` when reading or controlling a specific run. |
| `readSwarmAmount(input)` | Reads a positive whole number of turns or estimated US cents. Returns `undefined` for invalid input. |
| `swarmSpend(run)` | Counts reserved and consumed turns or the owner's estimated cost in cents. A confirmed refusal releases its reservation. Provider bills can differ. |
| `isSwarmSuspended(error, runId)` | After a failed `swarms.get`, show Stop only for a suspension naming this run. Refresh after the stop. |
| `swarmStatus(run)` | Derives the overall state, including pending stops, unresolved attempts and publication. |

The readers return `undefined` for an invalid response. After an uncertain push, use `swarms.control` with `action` set to `inspect` and the existing run ID. This only reads the target.

AI-assisted section by OpenAI Codex (GPT-6). Reasoning effort unavailable.

## Threads, workspaces, the window

| Export | What it gives |
| --- | --- |
| `useIndex()` | Workspaces, threads, theme and settings (the `index` topic), `models` (how many models pi can use) and `widgets` (those the user's init file declares). |
| `useThreads()`, `useThreadSummary(threadId)` | Thread summaries by id; one thread's (title, process state, workspace). |
| `useThread(threadId)` | `{ state, closed }`: a thread's full state (transcript, tools, queue, pending interactions). Its image blocks carry `url` (an HTTP path of the daemon to load the image from) instead of base64 `data`. |
| `useThreadCost(threadId)` | `{ session, subagents }` in US dollars, as the header shows. |
| `useHeaderView(summary)` | What a thread runs on: title, `model`, `models`, `thinking`, `thinkingLevels`, context usage and process state. Every widget asking about one thread shares the calls. |
| `useBackground(threadId)` | What `omfp:background` shows: `{ rows, sections, running, stop(jobId), clearFinished(), opened(row) }`. |
| `useRunningInBackground(threadId)` | How many of the thread's background commands run. |
| `useBackgroundBadge(threadId)` | The header badge's `{ count, label, progress, details }`: the running command count and label, inline progress for a single command and per-command details for the tooltip. |
| `useTickingClock(until)` | The window's Unix time in milliseconds, refreshing once a second until `until` (`Infinity` keeps ticking; `undefined` takes no ticks). Use a monotonic clock for measuring elapsed time. |
| `useWorkspaces()`, `useWorkspace(workspaceId)` | Workspaces by id; `{ workspace }` (`name`, `path`, `folders`), live. |
| `useViews(workspaceId)` | The workspace's views manifest, keymap and widget folders (the `views/<id>` topic). |
| `useShellViews()` | In the `modeLine` slot: the resolved `views` (`id`, `title`, optional `live` tooltip), `current` view ID, `onSelect(id)`, `openPicker()`, whether the default switcher is `visible`, and whether the window is a `phone`. Undefined elsewhere. |
| `usePhoneAreas()` | In the `phoneBar` slot: the available `areas` (`threads`, `chat`, `side`), the `selected` area, `select(area)` and `openCommands()`. Undefined elsewhere. |
| `useCurrentWorkspaceId()` | The workspace this window works in. |
| `useActiveView(viewIds)`, `chooseView(host, viewId)` | The view the window shows for the selected thread, and switching it. |
| `useTopic(topic)` | Follows a topic (`index`, `thread/<id>`, `views/<id>`, `job/<id>`, `terminal/<id>`) while mounted. |
| `useSnapshot(select)` | `select(snapshot)` over the window's model, re-rendering when the result changes by identity: return a part of the snapshot, never a new object. |
| `useConnection()` | The connection status. |
| `useHost()` | The window's host (`client`, `window`, `commands`), for `chooseView`, `requestLogin`, `registerCommand`. |
| `useWindowState(key)` | `[value, set]` of a window key (below). |
| `useTranscriptView()` | In the widget of the chat's `transcriptRail` slot (`ctx.shell.slot("transcriptRail", …)`, drawn over the transcript's right edge): `outline` (the message rows: `row`, `role`, `text`, `at`), `rows`, `current`, `matches`, `subscribe((position, byUser) => …)`, `topRow()`, `scrollToRow(row, focus)`; `undefined` elsewhere. `omfp:rail` is one. |

## Actions

| Export | What it does |
| --- | --- |
| `useThreadActions()` | `select`, `rename`, `archive`, `stop`, `restart`, `sendDraft(accepted?)`, `createDraft(created?)` (allows an empty draft), `compact(threadId, instructions?)`, … |
| `useOpenFile()` | `openFile(path, { line?, diff? })`: opens a file in a tab of the `main` slot (else a panel); a bare or partial name finds the file. |
| `useMissingFile(path, missing, { line?, diff? })` | While `missing`, finds the file `path` names and opens it or lets the user pick. |
| `useFileTabs(workspaceId)` | `{ tabs, widgets, active, select(id), close(path), closeTab(id) }`: this window's tabs of the `main` slot. |
| `useNotify()` | `notify({ title, body, threadId?, url?, tag?, urgency? })` (omfp://docs/notifications). |
| `useReportError()` | `report(error)`: an error toast, kept in `:messages`. Use it in the `catch` of every user action. |
| `useReportSuccess()` | `report(text)`: a success toast for the result of a user action. |
| `useAnnounce()` | `announce(message)` for screen readers. |
| `useConversationActions()` | `{ copy(threadId), copyMessage(view), export(threadId) }`: a conversation as Markdown. |
| `useUrlActions()` | `{ open(url), copy(url) }`. |
| `useSettings()`, `useSetSettings()` | The daemon's effective settings, live; `set(patch)` changes them until restart (omfp://docs/settings). |
| `callUser(host, method, params?)` | Calls a daemon-wide method of the user's `init.ts` (`user.call`); the method learns this window as its `caller`. |
| `onThreadSignal(host, threadId, name, listener)` | Hears a plugin's `ctx.threads.signal(threadId, name, data)`: `listener(data)` while this window follows the thread; returns its removal. |
| `usePathSources()` | `{ complete(path) }` for the kit's `PathField`: directories on the daemon's machine. |
| `ThreadLink` | `<Markdown text={…} threadLink={ThreadLink} />`: renders `omfp://thread/<id>` links as the chat does. |

Both draft actions take an optional synchronous function of the new thread ID. The list can select
the new row while its first message is still pending. Use `useDraftComposer(selectedThreadId)` to
keep the first composer with that row. The callback runs only after acceptance, while this window
still owns the draft and the thread remains available. If the callback throws, the window reports
the problem and still retires the submitted draft. `sendDraft` resolves to `true` for the accepted
message. `createDraft` returns the new ID on success or `undefined` if setup failed, so a dependent
operation such as starting voice can stop.

`restoreFailedPrompts(draft, failures)` returns a draft with the failed messages before the current work.
Pass the original messages in submission order. An empty list leaves the draft unchanged. Paste chips that
would conflict expand to their own text. The function changes no window state and sends nothing.

Use `restorePromptDraft(host.window, field, restored, result)` to put the result in `field`, either
`DRAFT_MESSAGE` or `draftKey(threadId)`. Pass `"unknown"` if the message might already have been sent,
`"refused"` for a known refusal or `"accepted"` if the new thread disappeared after acceptance.
`usePromptReview(field)` returns `"unknown"` or `"accepted"` while the message needs review, and
`undefined` otherwise. `usePromptReminder(field)` reports the same need as a boolean.
Editing or discarding the draft clears the reminder.

## Window keys

Read with `useWindowState(KEY)`; the `set` writes a request.

| Export | What it holds |
| --- | --- |
| `SELECTED_THREAD` | The thread id this window shows. |
| `DRAFT_THREAD` | The draft workspace with its selected Pi model or native account, if any. It becomes `undefined` when the new thread takes its place in the list. |
| `DRAFT_MESSAGE` | The text, pasted text chips and images of the first message in this window. |
| `DRAFT_READS` | The composer's outstanding image reads and uploads for the first message. Each resolves to whether all its files attached. Use `sendDraft()` to wait for them and send once. |
| `DRAFT_CREATING` | True while the first message is being prepared or the thread is starting. Keep the message and destination read-only until it clears. A reply respects any later chat selection. |
| `FRAME_LAYOUT` | `"wide"`, `"narrow"` or `"mobile"`: read it to give way on a phone; never set it. |
| `REVEAL_WIDGET` | `{ reference, nonce, instance? }` (a new `nonce` per request): shows that widget; with `instance`, only the node whose `instance` prop is it (omfp://docs/views, Reveals). |
| `OPEN_JOB` | `{ workspaceId, job, nonce }`: opens a declared job's runs in `omfp:jobs` (reveal `omfp:jobs` too). |
| `OPEN_BACKGROUND_JOB` | `{ threadId, jobId, nonce }`: opens a background command's row in `omfp:background` once that thread shows (reveal `omfp:background` too). |
| `FOCUS_COMPOSER` | The thread whose composer takes the focus once it shows. |

## MCP in a widget

`useMcp` and `useMcpTool` reach the workspace's MCP servers (as `omfp:mcp` lists them) from the daemon, no thread
needed. On `unauthorized`, send `/mcp login <name>` in a thread of the workspace (Reauthorize in `omfp:mcp`); an
unknown server is `not_found`.

```tsx
import { Card, EmptyState, Log } from "omfp/kit";
import { mcpText, useMcpTool } from "omfp/sdk";

export default function Issues() {
  const issues = useMcpTool("linear", "list_issues", { limit: 10 });
  if (issues.error !== undefined) return <EmptyState icon="inbox" title="Linear failed">{String(issues.error)}</EmptyState>;
  return <Card title="Linear issues"><Log lines={mcpText(issues.data).split("\n")} /></Card>;
}
```
