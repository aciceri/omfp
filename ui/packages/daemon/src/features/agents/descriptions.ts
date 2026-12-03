/**
 * The description of every protocol method (PRT-092), one line each, for the method catalogue (AGT-042): carried over
 * from the Rust daemon's method table (its doc comments), now maintained here next to `@omfp/protocol`'s `METHODS`.
 */

export const METHOD_DESCRIPTIONS: Readonly<Record<string, string>> = {
  "system.hello": "Authenticates the connection and negotiates the protocol version.",
  subscribe: "Starts delivery of a topic.",
  unsubscribe: "Stops delivery of a topic.",
  watch:
    "Sets whether the live subscription of a `thread/<id>` topic watches the thread, without a new snapshot (PRT-223): `false` when the window only keeps it for a quick return, `true` when a widget shows it again.",
  "fs.complete": "Child directories of a path on the daemon host (DMN-021).",
  "workspaces.create":
    "Creates a workspace: a new folder under the workspaces root, optionally holding a link to a directory.",
  "workspaces.update": "Renames a workspace.",
  "workspaces.remove": "Removes a workspace without threads and its folder (links unlinked, never followed).",
  "workspaces.rescan": "Lists the workspace folder's top-level folders again.",
  "workspaces.read_file": "A file of a workspace with its hash and `HEAD` text (DMN-089).",
  "workspaces.find_file":
    "Files across the workspace folder and its git working trees: strict name/path lookup or fuzzy path search (DMN-092).",
  "workspaces.write_file": "Writes a file of a workspace unless it changed since it was read (DMN-090).",
  "workspaces.reorder": "Puts a workspace just before another in the left column, or last (PRT-170, DMN-281).",
  "threads.create": "Creates a thread in an existing or a new workspace.",
  "threads.update": "Renames a thread or changes its approval mode.",
  "threads.reorder":
    "Puts a thread just before another of a workspace in the left column, or last; another workspace moves it there (PRT-171, DMN-282, DMN-283).",
  "threads.archive": "Archives a thread; `jobs` says what happens to the runs its agent started (PRT-208).",
  "threads.unarchive": "Brings an archived thread back.",
  "threads.delete": "Deletes a thread; its workspace is kept; `jobs` as for `threads.archive` (PRT-208).",
  "threads.fork":
    "Forks a thread into a new thread of the same workspace, with its conversation up to an entry (DMN-300); the source is untouched.",
  "threads.search": "Threads whose conversation text contains a query (DMN-076).",
  "thread.prompt": "Sends a prompt.",
  "thread.steer": "Steers the running turn.",
  "thread.follow_up": "Queues a follow-up.",
  "thread.abort": "Aborts and returns the queued messages.",
  "thread.queue.remove": "Removes a queued message.",
  "thread.queue.promote": "Promotes a queued message.",
  "thread.set_model": "Changes the model.",
  "thread.set_thinking": "Changes the thinking level.",
  "thread.models":
    'Available models. Each entry supplies `provider` and `id`: use `threads.create { model: "<provider>/<id>", workspace: ... }`, or `thread.set_model { threadId: ..., provider: "<provider>", modelId: "<id>" }`.',
  "thread.thinking_levels": "Available thinking levels.",
  "thread.commands":
    "Available slash commands; never starts the thread host: without a running pi, the commands it last announced.",
  "thread.compact": "Compacts the context.",
  "thread.tree": "Session tree.",
  "thread.navigate": "Moves the session leaf.",
  "thread.fork": "Forks into a new session file of the same thread; `threads.fork` makes a new thread instead.",
  "thread.label": "Labels a session entry.",
  "thread.subagents": "Subagents of the thread.",
  "thread.subagent_messages": "A subagent's transcript.",
  "thread.subagent_steer": "Steers a subagent.",
  "thread.subagent_cancel": "Cancels a subagent.",
  "thread.goal": "Reads or changes the session goal.",
  "thread.btw": "Asks a side question.",
  "thread.bash": "Runs a shell command in the session.",
  "thread.state":
    "pi's full session state (`get_state`, with tool definitions and system prompt: tens of KB); starts the thread host.",
  "thread.session":
    "The small facts of the thread's pi session (id, file, model, state, usage) without starting the thread host (PRT-125).",
  "thread.restart": "Restarts the thread host.",
  "thread.resume":
    "Continues a turn a daemon restart interrupted (`interruptedAt`, PRT-230): starts the thread host and sends a notice asking the agent to check what was in progress and continue; `conflict` when the thread has no interrupted turn.",
  "thread.stop": "Stops the thread host; with `cascade`, those of every thread it spawned too (PRT-085, AGT-071).",
  "thread.live_connect": "Starts a live voice session on the client's WebRTC peer (DMN-100).",
  "thread.live_start":
    "Starts a live voice session on the daemon machine's microphone and speakers (DMN-109): the desktop webview has no WebRTC (S-09).",
  "thread.live_stop": "Stops the thread's live voice session, if any (DMN-102).",
  "thread.live_mute": "Mutes or unmutes the live voice session (DMN-102).",
  "interaction.respond": "Answers an interactive request; `already_resolved` if another client answered first.",
  "card.answer":
    "Ends the wait of a thread's `omfp_card` call with a submitted value or a cancel; `already_resolved` when the call does not wait (PRT-224).",
  "theme.get": "The user's theme CSS (DMN-075).",
  "theme.set":
    "Replaces the user's theme CSS (the config folder's `theme.css`); `null` restores the built-in themes (DMN-075).",
  "settings.get":
    "The effective daemon-wide settings: what the user's init.ts declares (`ctx.settings`, `ctx.keys.bind`) with the runtime changes over it (DMN-1206, UI-097).",
  "settings.set":
    "Applies settings at once until the daemon restarts or the next `workspaces.reload_init`; nothing is written: to keep a value, declare it with `ctx.settings` in the user's init.ts (DMN-1206).",
  "views.set": "Writes the workspace's views manifest, `.omfp/views.json` (DMN-083).",
  "widgets.copy": "Copies a built-in or user widget into the workspace's `.omfp/widgets/` (DMN-087).",
  "widgets.state_set": "Stores one key of a widget instance's state (DMN-086).",
  "widgets.report": "Reports what this window shows of a workspace's widgets; replaces its previous report (PRT-043).",
  "widgets.compile": "Compiles a card's one-file widget source to an ES module, writing nothing (PRT-225).",
  "jobs.start": "Runs a shell command in the workspace folder as a job (DMN-080).",
  "jobs.kill": "Kills a job's process group (DMN-081).",
  "jobs.output": "A job's state, exit and newest output (PRT-353).",
  "terminals.start": "Starts an interactive PTY session in a workspace (TRM-100).",
  "terminals.screen": "The current plain-text terminal screen, optionally waiting for a revision change (TRM-106).",
  "terminals.input": "Writes base64-encoded bytes to a PTY session (TRM-101).",
  "terminals.resize": "Resizes a PTY session (TRM-101).",
  "terminals.kill": "Kills a PTY session (TRM-101).",
  "jobs.list": "The declared jobs of a workspace, as on `jobs/<id>` (PRT-202).",
  "jobs.runs": "The stored runs of a declared job, newest first (PRT-203).",
  "jobs.run": "Starts a run of a declared job (PRT-204).",
  "jobs.define": "Writes a job into `.omfp/jobs.json` and answers it once applied (PRT-205).",
  "jobs.remove": "Removes a job from `.omfp/jobs.json` (PRT-206).",
  "jobs.enable": "Enables or disables a job in `.omfp/jobs.json` (PRT-207).",
  "views.errors": "The init file errors every window showing the workspace reports (PRT-116).",
  "windows.list":
    "The windows that reported to the daemon, the most recently focused first: workspace, thread, view, errors (PRT-123).",
  "windows.state":
    "All a window reports: its views and where each comes from, its added commands and bindings, its errors and widgets (PRT-123).",
  "windows.run":
    "Runs a registered command (id or alias) in a window, by default the most recently focused one showing the workspace; never JavaScript (PRT-124).",
  "windows.check_widget":
    "Renders a widget out of sight in a window showing the workspace and returns what it rendered (PRT-124).",
  "windows.answer": "A window's answer to the daemon's `window_request` frame (PRT-124).",
  "notify.send":
    'Notifies the user: an omfp window shows it, and the devices subscribed to Web Push get it while no window has the focus (always with `urgency: "high"`) (PRT-240).',
  "agents.notify":
    'For a thread\'s agent: notifies the user about its thread, in the omfp window they use and, while no window has the focus (always with `urgency: "high"`), on their subscribed devices; opening it shows the thread. For a finished long task or when the user is needed, once per occasion, never for progress (PRT-452, DMN-1022).',
  "agents.open_file":
    "For a thread's agent: opens a file (`path` relative to the workspace, absolute or a partial name; `line`) as a file tab of the user's window following its thread (PRT-452, DMN-1023).",
  "agents.set_title": "For a thread's agent: renames its thread in the thread list (PRT-452, DMN-1024).",
  "push.key": "The daemon's VAPID public key, for `PushManager.subscribe` (PRT-241).",
  "push.subscribe": "Adds a device's push subscription, or replaces the one of the same endpoint (PRT-242).",
  "push.unsubscribe": "Removes a device's push subscription; an unknown endpoint is no error (PRT-242).",
  "push.devices": "The devices the daemon pushes to, the newest first (PRT-243).",
  "views.mount":
    "Mounts a widget (a reference or inline code) into a view or as a floating panel; replaces an earlier mount of the same id (PRT-080, AGT-061).",
  "views.mount_update": "Merges props into a mounted widget, or rewrites its inline code (PRT-081, AGT-062).",
  "views.unmount": "Removes a mounted widget or floating panel from the views (PRT-082, AGT-063).",
  "activity.list": "The activity log of agent-originated actions, newest first (PRT-086, AGT-072).",
  "prompts.history":
    "The prompts the user sent from omfp: the thread's first, then its workspace's, then the rest, newest first within each (PRT-127, DMN-216).",
  "prompts.predict_word":
    "Completes the word ending at the composer's caret with the daemon's local word predictor, learned from the prompts the user sent (PRT-226).",
  "prompts.predict_word_feedback":
    "Tells the daemon's word predictor that a shown completion was accepted or typed past (PRT-227).",
  "threads.list": "Thread summaries as on the `index` topic, without archived threads unless asked (PRT-090).",
  "workspaces.list": "Every workspace as on the `index` topic (PRT-091).",
  "workspaces.mcp_servers": "The MCP servers configured for a workspace, where each comes from, unchecked (PRT-110).",
  "thread.mcp_servers": "The MCP servers of a thread's workspace, checked by its running pi (`/mcp test`, PRT-111).",
  "thread.mcp_reconnect":
    "Reconnects a thread's MCP servers by restarting its idle thread host, then checks them again (PRT-112).",
  "workspace.call":
    "Calls a method the workspace's init files or evals define (`ctx.methods.define`) with `params` (PRT-331).",
  "workspaces.reload_init":
    "Evaluates the init files of the workspace (every workspace without `workspaceId`) again, and the user's init file in the user host (dropping the runtime changes of `settings.set`), and answers what loaded and what failed (PRT-330, DMN-1206).",
  "workspaces.check":
    "Checks the workspace's init files and widgets without touching what runs: type-check, a dry run in a throwaway host, every declared widget rendered out of sight in an open window; answers a Markdown report (AGT-342).",
  "mcp.tools": "The tools of a workspace's remote MCP server, listed by the daemon itself, no thread needed (PRT-220).",
  "mcp.call":
    "Calls a tool of a workspace's remote MCP server from the daemon, with pi's OAuth login for it (PRT-221).",
  "auth.status":
    "How many models pi can use; checked by a short-lived pi the first time or on `recheck`, then kept current, and the `.env` file where API keys go (PRT-140).",
  "auth.models":
    'Available usable models before creating a thread, from a short-lived pi (UI-023, UI-030). Each entry supplies `provider` and `id`: use `threads.create { model: "<provider>/<id>", workspace: ... }`, or `thread.set_model { threadId: ..., provider: "<provider>", modelId: "<id>" }`.',
  "auth.providers":
    "The providers pi can log in to with OAuth and whether it holds a credential for each, from a short-lived pi (PRT-129).",
  "auth.login":
    "Logs pi in to a provider; the flow (the URL to open, progress, a code to paste) goes to the calling window as `login_*` window requests (PRT-130, PRT-131).",
  "auth.login_cancel": "Cancels the running login, if any; its `auth.login` fails (PRT-132).",
  "auth.logout": "Removes every credential pi stored for a provider (PRT-133).",
  "oauth.callback":
    "Relays the address a browser ended on after an OAuth sign-in pi started (a thread's `/mcp reauth`, else the running login) to pi's loopback callback listener on the daemon's host (PRT-212, DMN-340..DMN-342).",
};
