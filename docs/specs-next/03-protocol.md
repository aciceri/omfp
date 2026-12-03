# 03 — UI ↔ daemon protocol

One WebSocket per client; JSON frames. Windows subscribe to topics and call methods; a thread's topic carries pi's
session events as the reducer of `@omfp/core` consumes them (D-26). Methods a workspace defines are reached through
`workspace.call` (D-32).

| ID | Requirement |
| --- | --- |
| PRT-150 | The `system.hello` result MUST carry `fileBase` (`/files/<key>`, DMN-250): a client loads file `path` of workspace `id` from `<fileBase>/<id>/<path>`. |
| PRT-195 | `FileContent` MUST carry `outside: boolean`: `true` for a file read by an absolute path outside the workspace folder (DMN-310), `path` then absolute and `repo` its git working tree (DMN-311); a missing field reads as `false`. A client MUST NOT offer to write an `outside` file (UI-700). |
| PRT-196 | `workspaces.read_file` MUST accept an absolute path outside the workspace (DMN-310); `write_file` answers it `bad_request` (DMN-313), strict `find_file` no candidate (DMN-312). A relative path leaving the folder is `bad_request` for all three. Fuzzy `find_file` never searches outside (DMN-092). |
| PRT-197 | A client MUST load the raw bytes of a file outside the workspace folder from `<fileBase>/<id>/<absolute path>` (PRT-150; `//` after the id, each segment percent-encoded) (DMN-314). |
| PRT-129 | `auth.providers {}` MUST answer `AuthProviders { providers }`: each provider pi-ai can log in to with OAuth, `{ id, name, available, authenticated }` (`name` the login's, `authenticated`: a stored credential or an environment key). |
| PRT-130 | `auth.login { providerId }` MUST log in (DMN-220) and answer `LoggedIn { providerId, name }` once the credential is stored; unknown provider `bad_request`, the flow's failure `omp_error`, a cancelled login `conflict` (PRT-132). |
| PRT-131 | A login's flow reaches one window (DMN-221) as `window_request`s with `providerId`, `name`: notices `{ kind: "login_url", url, launchUrl: null, instructions }` and `{ kind: "login_progress", message }`; `{ kind: "login_input", message, placeholder }` is answered with `answer: { kind: "login_input", value }`. |
| PRT-132 | `auth.login_cancel {}` MUST cancel the running login (DMN-222) and answer `LoginCancelled { providerId }`, `null` when none ran. |
| PRT-133 | `auth.logout { providerId }` MUST answer `LoggedOut { providerId, removed, remainingSource }`: how many stored credentials it removed and what still authenticates the provider (pi's source label, e.g. an environment variable), `null` when nothing does. |
| PRT-140 | `auth.status { recheck? }` MUST answer `AuthStatus { models, keysFile }`: how many models pi can use now with omfp's credentials (counted on every call, publishing a changed count as `models_changed`) and `keysFile`, omfp's `auth.json` (where an `api_key` credential goes). `auth.models {}` MUST answer `{ models: [{ id, name, provider }] }` of those models. |
| PRT-050 | `thread.live_connect { threadId, sdpOffer, voice? }` MUST answer `LiveConnected { sdpAnswer, voice, context }` (DMN-100, DMN-118); `thread.live_stop { threadId }` answers `{}`; `thread.live_mute { threadId, muted }` answers `LiveMuted { muted }` (DMN-102). |
| PRT-052 | A thread's live session MUST reach windows as thread events folded by `@omfp/core` into `ThreadState.live { owner, phase, transcript, context_end }` and `live_error`: `live_session { owner \| null }` opens or closes it, `live_phase { phase }` and `live_transcript { role, turn, text, final }` (a final line keeps its text) update it, `live_end { error? }` closes it with `live_error`, and the host's process stopping closes it. |
| PRT-053 | `thread.live_start { threadId, voice? }` MUST be `bad_request` (DMN-948). |
| PRT-330 | `workspaces.reload_init { workspaceId? }` MUST answer `ReloadedInit { workspaces: [{ workspaceId, loaded, errors: [{ file, message }] }] }` once the init files of the workspace (every workspace without one) were evaluated again (DMN-974); unknown workspace `not_found`. |
| PRT-331 | `workspace.call { workspaceId, method, params? }` MUST answer the result of `method`, a method the workspace's init files or evals define (`ctx.methods.define`), called with `params`; a method it does not define is `not_found`. |
| PRT-043 | `widgets.report` (AGT-026) replaces the connection's report on its view's workspace widgets, forgotten on close. Per instance: `state` (`loading`, `rendered`, `compile_error`, `load_error`, `render_error`), `errors`, `console`, `text`, `jobs`. Kept: ≤4,000 chars of `text`, 20 `errors`, 20 `console`, 10 job `tail` lines, entries ≤2,000 chars. |
| PRT-116 | `views.errors { workspaceId }` MUST answer `ViewErrors { windows: [{ client, errors }] }`: one entry per window whose latest report is on the workspace, in connection order, `errors: []` included; unknown workspace `not_found`. |
| PRT-123 | `windows.list { workspaceId? }` MUST answer one `{ windowId, client, workspaceId, threadId, focused, activeView, errors }` per reporting window (DMN-205), most recently focused first; `windowId` is its `connection`, `errors` a count. `windows.state { windowId }` answers its PRT-122 fields, `fileErrors` and widget reports. Unknown: `not_found`. |
| PRT-124 | **Window requests** `{ type: "window_request", id, request }` go to one window's connection: `{ kind: "run_command", command, args }` (`windows.run`) and `{ kind: "check_widget", reference, version, timeoutMs }` (`windows.check_widget`); `windows.answer { requestId, answer }` answers with `{ kind: "ran", command }`, `{ kind: "not_run", reason: "unknown" \| "disabled" \| "failed", message }` or `{ kind: "checked", report, settled }`. `windows.run` answers `RanInWindow { windowId, command }`, `windows.check_widget` `WidgetChecked { windowId, report, settled }`. |
| PRT-225 | `widgets.compile { code }` MUST answer `{ module }`, `code` compiled as `card.tsx` (DMN-973), refusing relative imports; a compile error is `bad_request` with `card.tsx:line:column: message`. It touches no file; a window loads the module from a `blob:` URL. |
| PRT-226 | `prompts.predict_word { text, cursor }` MUST answer `PredictedWord { suffix }`: the characters completing the word ending at `cursor` (UTF-16 index), `null` when none (DMN-949); a cursor outside the text is `bad_request`. |
| PRT-227 | `prompts.predict_word_feedback { text, cursor, suggestion, accepted }` MUST answer `{}` once the feedback is recorded (DMN-951). |
| PRT-400 | `threads.list { includeArchived?, workspaceId? }` MUST answer `ThreadList { threads }` in the `index` topic's order, archived threads only with `includeArchived`, only `workspaceId`'s with it (none for an unknown one); `threads.update { threadId, title?, approvalMode? }` answers the `ThreadSummary` with the trimmed title as `set` and stores the approval mode (as `threads.create`'s; `thread.session` answers it, a fork inherits it; an unknown mode is `bad_request`); `threads.archive`, `threads.unarchive`, `threads.delete` and `threads.reorder` answer `{}`. A summary carries `archivedAt` while archived. |
| PRT-401 | `threads.fork { threadId, entryId? }` MUST answer the new thread's `ThreadSummary`, whose `forkedFrom` is `{ threadId, title, entryId?, message? }` (DMN-1072, DMN-304). |
| PRT-086 | `activity.list { threadId?, before?, after?, limit? }` (permission `Read`) MUST answer `{ entries, more }` from the activity log (DMN-160), newest first, entries `{ seq, at, threadId, client, method, params, error }`; `before`/`after` filter by `seq`; `limit` defaults to 50, capped at 500; `more` tells whether matches were left out. |
| PRT-127 | `prompts.history { threadId?, workspaceId?, query?, limit? }` (permission `Read`) MUST answer `PromptHistory { prompts }` ordered as DMN-217: this thread's, then this workspace's, then the rest, newest first within each; `query` filters; `limit` defaults to 100, at most 1,000. |
| PRT-229 | `ThreadSummary` carries `interruptedAt?: number` (unix ms): the daemon stopped, or the thread's omp exited on its own, while that omp was mid-turn or waiting on async work (DMN-370, DMN-377), until a resume or a message continues the turn (DMN-372, DMN-373). |
| PRT-230 | `thread.resume { threadId }` (permission `Drive`) MUST continue the interrupted turn (DMN-372) and answer `PromptResult { promptId, agentInvoked }` like `thread.prompt`; a thread without `interruptedAt` is `conflict`, an unknown one `not_found`, an omp that cannot start `thread_failed` (DMN-212). |
| PRT-231 | `Settings.daemon` and `settings.set`'s `daemon` MUST be `{ deleteArchivedAfter? }`: `<n>m`, `<n>h`, `<n>d`, `<n>w` or `never` (`0` is taken as `never`; DMN-395), absent when nothing sets it (`7d`). Another form is `bad_request` from `settings.set`, nothing changed (DMN-396). |
| PRT-453 | `Settings` MUST be `{ ui, keymap, daemon?, agents?, error }` (DMN-1205, DMN-1206): `keymap` the user's `ctx.keys.bind` bindings `{ mode, keys, command, args? }` (by mode and keys), then those of `settings.set` (a later one of the same mode and keys replacing the earlier); `agents` `{ maxDepth? }` as the user's init file declares it; `error` `<file>: <message>` while the user's init file fails to load in the user host, else `null`. |
| PRT-041 | `job/<id>` (DMN-080): state `JobState { job, lines: [{ stream, text }], dropped }`; events `job_output { stream, text }` (appends) and `job_exited { code, signal, endedAt }` (status becomes `{ state: "exited", code, signal, endedAt }`). Unknown job: `not_found`. |
| PRT-200 | `jobs/<workspaceId>` (DMN-990): `JobsState { jobs: JobView[], error }`; `JobView { name, job, status, run, lastRun, nextAt }`: `job` with defaults filled in, `status` `disabled`, `idle`, `running`, `waiting` or `stopped` (DMN-326), `lastRun` the newest finished run not `skipped`, `nextAt` (Unix ms) the next scheduled start or service restart, else `null`. Events: `jobs_set { jobs, error }`, `job_updated { job }`, and informational `run_started` / `run_ended { run }`. Unknown workspace: `not_found`. |
| PRT-202 | `jobs.list { workspaceId }` MUST answer the workspace's `JobsState` as `jobs/<id>` holds it, for clients without a subscription; an unknown workspace is `not_found`. |
| PRT-203 | `jobs.runs { workspaceId, job, before?, limit? }` MUST answer `{ runs, more }`: the kept runs of that job (DMN-330), newest first, `skipped` included, only before run `before` when given; `limit` defaults to 20, capped at 50. Undeclared jobs still answer kept runs; none gives `runs: []`. |
| PRT-204 | `jobs.run { workspaceId, job }` MUST start a `manual` run and answer its `RunInfo` once started (`startedBy` `{ kind: "user" }`, or `{ kind: "thread", threadId }` for an agent); a stopped or waiting service restarts with backoff reset (DMN-326). `not_found` unknown job; `conflict` disabled, running (DMN-324) or busy `reuse` thread (DMN-992). |
| PRT-209 | A thread a prompt run created (DMN-992) MUST carry `createdBy: { kind: "job", job }`, `job` the job's name in the thread's workspace. |
| PRT-210 | `Workspace` MUST carry `jobs?: JobCounts { total, manual, schedule, service, running, failing, error }` (`error`: the jobs state has one, DMN-990), absent when the workspace declares no job and has no error; a change publishes `workspace_upserted` (DMN-335). |
| PRT-350 | `jobs.enable { workspaceId, name, enabled }` MUST override the declared job's `enabled` in the daemon's memory and answer its `JobView` once applied (DMN-990: disabling tears it down, enabling sets it up without catch-up); the override lasts until the job's declaration changes or the daemon restarts. `not_found` for a job the workspace does not declare. |
| PRT-351 | A `job_start` tool run (AGT-320) MUST show its job as a background job (PRT-100): its result carries `details.async { state: "running", jobId }`, then the daemon pushes `tool_execution_update` events for the same `toolCallId` at most every 250 ms while output comes and once when the job ends, each with `details.async { state, jobId }` (`completed` on exit 0, `failed` otherwise, `cancelled` when killed), `exitCode` once known and the newest output (≤ 8000 characters) as its text. |
| PRT-352 | `jobs.define` and `jobs.remove` MUST answer `bad_request`: jobs are declared in `init.ts` or an eval (D-34). |
| PRT-353 | `jobs.output { jobId, maxChars? }` MUST answer `{ jobId, command, state, exitCode, signal, output, omittedLines }` for a job the daemon holds (`not_found` otherwise): `state` as PRT-351, `output` its newest lines joined by line breaks, at most `maxChars` characters (default 16000), `omittedLines` the lines left out. |
| PRT-241 | `push.key {}` MUST answer `{ publicKey }`: the daemon's VAPID public key (DMN-920), the uncompressed P-256 point in unpadded base64url, for `PushManager.subscribe`. |
| PRT-242 | `push.subscribe { endpoint, keys: { p256dh, auth }, label? }` MUST keep the device's subscription (DMN-924), the same endpoint again replacing its keys and label; `push.unsubscribe { endpoint }` forgets it, an unknown endpoint being no error. Both answer `{}`. |
| PRT-243 | `push.devices {}` MUST answer `{ devices: [{ endpoint, label, createdAt }] }`, the subscribed devices, the newest first. |
| PRT-430 | `workspaces.mcp_servers { workspaceId }` MUST answer `McpServers { workspaceId, threadId: null, running: false, projectConfig, servers }`: every MCP server of the workspace (DMN-1094), `configured` or `disabled`, without any thread; `projectConfig` is `<workspace>/.pi/mcp.json`, existing or not. |
| PRT-431 | `thread.mcp_servers { threadId }` MUST answer `McpServers` with `threadId` and `running`: for a running thread each enabled server as its session saw it (DMN-1092); for one not running every server `configured` or `disabled`, without starting it. |
| PRT-432 | `thread.mcp_reconnect { threadId, name? }` MUST reconnect as DMN-1093 and answer `McpServers` as PRT-431. |
| PRT-433 | A server of `McpServers` MUST carry `name`, `transport` (`stdio`, `http`), `target` (command and arguments, or URL without query, fragment and user info), `source { path, workspacePath?, tool: "pi" }`, `state`, `checkable` (enabled: its threads connect it), `tools`/`error`; in pi's order, each name once. |
| PRT-434 | `mcp.tools { workspaceId, server }` MUST answer `McpTools { workspaceId, server, tools }`: every tool the server lists (DMN-1095), in order, each `{ name, title?, description?, inputSchema, outputSchema?, annotations? }` (`inputSchema` `{ "type": "object" }` when missing; nameless tools skipped); errors per DMN-1090. |
| PRT-435 | `mcp.call { workspaceId, server, tool, arguments? }` MUST call the tool with `arguments` (default `{}`) and answer `McpCallResult { content, structuredContent?, isError }` as the server sent them; errors per DMN-1090. |
| PRT-390 | **Subagent events**: a thread's topic MUST carry, for every subagent of its host (nested ones included), `subagent_lifecycle` `started` then exactly one of `completed`, `failed`, `aborted`, and `subagent_progress` on each tool call, tool end and model reply, with `progress.id` = the subagent id, `status`, `toolCount`, `recentTools`, `tokens`, `cost`, `resolvedModel`, `currentToolIntent` / `lastIntent`, `durationMs`; `parentToolCallId` is the `task` call that started it. |
| PRT-391 | **The `task` card follows its subagents**: for a `task` call of the thread's own session, every change of its subagents MUST also come as a `tool_execution_update` of that call (also after the call ended) whose `details` carry `progress` and `results` keyed by the item's `name`, else its position from 1, and `async { state: running \| completed \| failed \| cancelled, jobId, type: "task" }`. |
| PRT-392 | `thread.subagents { threadId }` MUST answer `{ subagents }`: every subagent its running host started (running and ended, `id`, `index`, `agent`, `agentSource`, `status`, `description`, `task`, `progress`); `[]` when the thread's host does not run, which this call never starts. |
| PRT-393 | `thread.subagent_messages { threadId, subagentId, fromByte? }` MUST answer `{ messages, nextByte, reset?, more? }` from the subagent's newest session file (`<sessionDir>/subagents/<id>/`): the messages of the complete lines from `fromByte` (pi's `system` messages left out), from 0 with `reset: true` when the file is shorter, at most a page of bytes (`more: true` when the file has more, DMN-1189); it works while the thread's host is stopped. Unknown subagent: `not_found`; an id that is not one (`../x`): `bad_request`. |
| PRT-394 | `thread.subagent_steer { threadId, subagentId, text }` and `thread.subagent_cancel { threadId, subagentId }` MUST answer `{}` (AGT-386); `not_found` when no subagent with that id runs, and when the thread's host does not run (never started by these calls). |
| PRT-240 | `notify.send { title, body, threadId?, url?, tag?, urgency? }` MUST notify the user and answer `{ window, devices }`: a `notify` window request to the focused window, else the one used last, and a push to the devices while no window has the focus or with `urgency: "high"`; title and body trimmed, a blank one, a title over 100 or a body over 500 characters, a `url` not starting with exactly one `/`, a `tag` over 64 characters are `bad_request`; `tag` defaults to `threadId`; nobody notified is `not_found`. |
| PRT-224 | `card.answer { threadId, toolCallId, answer }` MUST end the wait of `omfp_card` call `toolCallId` (AGT-346) with `{ kind: "submit", value }` or `{ kind: "cancel" }`, answering `{}`; a call no longer waiting is `already_resolved`, a thread whose host does not run `not_found`. |
| PRT-370 | `interaction.respond { threadId, interactionId, response }` MUST answer a pending dialog of the thread (DMN-1025) with `{ value }`, `{ confirmed }`, `{ cancelled: true }`, `{ answers }` or `{ data }`, answering `{}`; a `response` that is not an object is `bad_request`. |
| PRT-451 | **The hosts' agent methods**: `agents.read`, `agents.context`, `agents.thread_wait` and `agents.thread_wait_cancel` MUST answer `unauthorized` to any principal but a thread's agent; they are no protocol methods, and the method catalogue leaves them out. |
| PRT-452 | **Protocol methods for agents**: `agents.set_title`, `agents.notify` and `agents.open_file` (DMN-1022..DMN-1024) MUST act on the calling agent's thread and answer `unauthorized` to any other principal; the method catalogue lists them, so an agent calls them with `omfp_call`. |
| PRT-085 | `thread.stop { threadId, cascade? }` MUST answer `{ threadIds }`: the thread first, then with `cascade: true` the rest of its spawned tree (the threads it created, transitively) in stop order; `cascade` defaults to `false`. Stopping a thread without a process succeeds; an unknown thread is `not_found`. |

## Connection and authentication

| ID | Requirement |
| --- | --- |
| PRT-001 | The first client frame MUST be `system.hello`. Any other frame before a successful hello MUST close the connection with WebSocket close code 4401, and so does a hello that has not completed within 10 s (DMN-184). |
| PRT-002 | The token MUST travel in the `system.hello` payload, never in the URL. Comparison MUST be constant-time. |
| PRT-004 | `protocol` is an integer. If the client's version is not supported the daemon MUST answer with error `version_mismatch` listing the supported versions, then close. |
| PRT-005 | The hello response MUST include daemon version, the agent runtime's version (`pi <version>`), and warnings. |

## Envelope

| ID | Requirement |
| --- | --- |
| PRT-010 | Every request MUST have a client-chosen `id`, unique per connection; the response echoes it. Responses MAY arrive out of request order. |

## Topics, snapshots and catch-up

| ID | Requirement |
| --- | --- |
| PRT-020 | `subscribe` with `since` inside the thread's ring buffer (same `epoch`, `seq` ≥ oldest kept) MUST replay the missing events in order; otherwise it MUST return a snapshot. Without `since`, it returns a snapshot. |
| PRT-021 | The snapshot MUST be the thread state at exactly `seq`; applying the following events with the shared reducer MUST produce the same state the daemon has (TST-011). |
| PRT-022 | Events for a topic MUST be delivered in strictly increasing `seq` order without gaps. When a thread's process restarts, the subscription continues in a new `epoch` from `seq` 1 (the state carries over). A client that observes a gap, or a new `epoch` not starting at `seq` 1, MUST resubscribe. |
| PRT-023 | Each client has a bounded outbound queue. On overflow the daemon MUST drop that client's topic, send `resync_required` for it, and keep the connection open; the client resubscribes and gets a snapshot. |
| PRT-024 | `unsubscribe { topic }` MUST stop delivery for that topic. Closing the socket unsubscribes everything. |
| PRT-025 | The daemon MUST know which threads are being watched (at least one live watching subscription, PRT-222) for the idle reaper (DMN-034); a subscription that ends, is dropped (`resync_required`, a closed socket) or stops watching counts as the thread's last use. |
| PRT-222 | `subscribe { topic, since?, watch? }` MUST watch a `thread/<id>` topic unless `watch` is `false`: such a subscription delivers the topic alike but keeps no host from the idle reaper (DMN-356) and never makes its window the last used (DMN-357). Absent `watch` is `true`; `watch: false` on another topic is `bad_request`. |
| PRT-223 | `watch { topic, watch }` (permission `Connect`, window connections only, AGT-041) MUST set whether this connection's live subscription watches its thread (PRT-222) without new snapshot or replay, answering `{}`; an unsubscribed topic is `not_found`, `watch: false` on a non-thread topic `bad_request`. Effects as DMN-060, DMN-034. |

## Methods

| ID | Requirement |
| --- | --- |
| PRT-054 | A **transient frame** `{ type: "transient", topic, event }` carries a momentary value outside the event stream: no `seq`, never replayed or in a snapshot, sent only to current subscribers, dropped (no `resync_required`) on a full queue. The only `TransientEvent` is `live_levels { input, output }` on `thread/<id>` (DMN-110). |
| PRT-055 | The thread state MUST carry `subagents`: per subagent id, the last `subagent_lifecycle` payload (`lifecycle`) and last `subagent_progress` payload (`progress`), each `null` until sent; finished subagents stay (UI-081). |
| PRT-056 | The thread state MUST carry `goal`: the `goal` of the last `goal_updated` frame (`null` when none); a `history` event keeps it. A `goal_updated` without a `goal` key does not decode (an `unknown` notice). |
| PRT-057 | The thread state MUST carry `todo_phases`: the phases of the transcript's last `todo` tool result that committed some (not an error, not a `view`), `[]` without one; a `blocked` task status reads as `pending`. A `message_end` of such a result replaces them; a `history` event recomputes them. |
| PRT-100 | A tool run MUST carry `background`: the background job the call became, else `null` — `{ job_id, state, output, exit_code }`, state `running`, `completed`, `failed` or `cancelled`. A `tool_execution_update` with a job frame replaces it; it survives `tool_execution_end`. A frame with another state is ignored. |

## Agent tools

| ID | Requirement |
| --- | --- |
| PRT-094 | An activity entry's `threadId` (PRT-086) MUST be `null` for a call of the MCP principal (AGT-053); its `client` then names the MCP client. |

## MCP servers

| ID | Requirement |
| --- | --- |
| PRT-110 | `workspaces.mcp_servers { workspaceId }` (permission `Read`) MUST answer `McpServers { workspaceId, threadId: null, running: false, projectConfig, servers }`: every MCP server of the workspace (DMN-190), `configured` or `disabled`, without starting a host; `projectConfig` is `<workspace>/.pi/mcp.json`, existing or not. |
| PRT-111 | `thread.mcp_servers { threadId }` (permission `Read`) MUST answer `McpServers` with `threadId` set and `running`: with a running host each `checkable` server it checked (DMN-191) is `connected` (with `tools`) or `failed` (with `error`); others, and all of a stopped thread, stay `configured`. It never starts the host. |
| PRT-112 | `thread.mcp_reconnect { threadId, name? }` (permission `Drive`) MUST restart the thread's session (DMN-192) and answer `McpServers` as PRT-111, checking only `name` when given. A thread that is not settled is `conflict` and keeps running; a stopped thread is started. |
| PRT-114 | A server's `state` MUST be `configured` (enabled, not checked), `connected` (pi connected and listed its `tools`), `failed` (pi's `error`) or `disabled` (`enabled: false`): what pi's last check saw, not a live connection. |
| PRT-120 | The thread state's `notices` (UI-043) MUST also hold local slash command output, `{ type: "command_output", data: { text } }`, and URLs the agent asks to open, `{ type: "open_url", data: { id, url, launchUrl?, instructions? } }`; unlike other notices they survive a `history` event, placed at most after its last message. |
| PRT-170 | `workspaces.reorder { workspaceId, beforeId? }` (permission `Manage`) MUST answer `{}`, placing the workspace just before `beforeId`, or last without it (DMN-281). |
| PRT-171 | `threads.reorder { threadId, workspaceId?, beforeId? }` (permission `Manage`) MUST answer `{}`, placing the thread before `beforeId` (absent: last) in `workspaceId` (absent: its own; another one moves it, DMN-283) (DMN-282). |
| PRT-134 | `RestartReason` MUST be `mcp_config` (the MCP servers pi would load changed), `mcp_reauth` (a server was reauthorized with `/mcp reauth`) or `login` (a login stored a credential, DMN-224), so a window names it (UI-349). |

## Views and jobs

| ID | Requirement |
| --- | --- |
| PRT-040 | `views/<workspaceId>` (DMN-082): state `ViewsState { manifest, error, widgets: [{ source: "workspace" \| "user", name, version, entry }], stored }`; events `views_manifest { manifest, error }`, `views_widgets { widgets }` (replacing those fields) and `widget_stored { instance, key, value }` (`null` removes). Unknown workspace: `not_found`. |
| PRT-060 | `ViewsState` (PRT-040) carries `keymap: [{ mode, keys, command, args? }]` and `keymapError: string \| null` from the workspace's init files (`ctx.keys.bind`); `views_keymap { keymap, error }` replaces both. Missing fields read as no bindings, no error. |
| PRT-095 | `IndexSnapshot.init` and `ViewsState.init` (`string \| null`) are the versions of the user's init file (DMN-185) and `.omfp/init.ts`, replaced by `init_changed` / `views_init { init }`; missing reads as `null`. A client loads one from `<widgetBase>/init/<user \| workspace id>/<version>/init.ts` (`404` without a file). |
| PRT-141 | `IndexSnapshot` carries `models: number \| null` (DMN-235; `null` until checked), replaced by `models_changed { models }`, and `login: LoginActivity { providerId, name, url, instructions, progress } \| null` (DMN-290), replaced by `login_changed { login }`; missing fields read as `null`. |
| PRT-122 | `widgets.report` carries `window?: { threadId, focused, activeView, defaultView, views, commands }` (UI-350, UI-351): `views` `{ id, title, source, widgets }` in switcher order, `commands` the non-built-in ones `{ id, title, aliases, source, widget, enabled, bindings }`. Missing reads as an empty state; kept with the report (DMN-205). |
| PRT-065 | The thread state MUST carry `notify`, the last `notify` event's `{ id, connection, title, body }` (`null` before one; a process change keeps it); a malformed event changes nothing. A window acts only on requests naming its own connection, once per `id`. |

## No terminal handoff

| ID | Requirement |
| --- | --- |
| PRT-135 | The protocol MUST NOT have singular `terminal.*` methods (unknown method, `bad_request`), a terminal permission or a `terminal` thread process state. Daemon-owned PTYs use `terminals.*` and `terminal/<id>` (TRM-100..106); `terminals.screen` `waitMs` is at most 30,000. Binary WebSocket frames are `bad_request` (TRM-103). |
| PRT-450 | `ThreadSummary.approvalMode` MUST be the thread's approval mode (DMN-952) when it is not `yolo`, absent otherwise: set from `threads.create` and `threads.update` (`approvalMode`), inherited by `threads.fork`, published as `thread_upserted` whenever it changes and present in the `index` snapshot after a restart. |
