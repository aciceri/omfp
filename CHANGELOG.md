# Changelog

User-facing changes, in English. Significant changes go under `Unreleased`, grouped into Added, Changed, Fixed,
Removed or Security; omit empty groups and internal refactoring. Include migration steps for incompatible changes.
At release time, move these entries under `## <version> — YYYY-MM-DD` and leave a fresh `Unreleased` section above it.
The version's section is also the source of the GitHub release notes.

## Unreleased

**Before upgrading**, stop the daemon and back up the entire data directory. Opening it migrates the
store even if you only use Pi. To try the new version separately, start it with a fresh `--data` directory.
To roll back, reconcile outstanding runs and Git updates, stop the new daemon and point the old one at
the pre-upgrade copy. Keep the upgraded directory for its receipts. Restoring a backup cannot undo a push.

*AI-assisted migration and harness notes by OpenAI Codex (GPT-6). Reasoning effort unavailable.*
*AI-assisted thread startup note by OpenAI Codex (GPT-6). Reasoning effort unavailable.*
*AI-assisted context menu notes by OpenAI Codex (GPT-6). Reasoning effort unavailable.*
*AI-assisted hidden chat fix note by Claude (Fable 5.2, `claude-fable-5-2`). Reasoning effort 80.*
*AI-assisted notes on busy icon buttons and composer parts' draft panels by Claude (Opus 5.6, `claude-opus-5-6`). Reasoning effort max.*
*AI-assisted note on views as Android apps by Claude (Fable 5.2, `claude-fable-5-2`). Reasoning effort max.*
*AI-assisted notes on following a trunk by Claude (Fable 5.2, `claude-fable-5-2`). Reasoning effort max.*
*AI-assisted note on keeping loaded modules in outdated windows by Antigravity (Gemini).*
*AI-assisted notes on selecting and copying on a phone by Claude (Opus 5.6, `claude-opus-5-6`). Reasoning effort max.*
*AI-assisted notes on mobile scroll-up stability and reading-position anchoring by Antigravity (Gemini).*

### Added

- On a touch screen, one tap on **Paste** puts a copied text, link or picture into an empty message box. iPhones ask
  first when another app did the copying.
- One tap copies a block of code. Commands and code in a reply, and the command, output or file of a tool card, have
  a copy button in their corner, on phones and desktops. It takes the whole text, also where a card shows only a part
  of it, and leaves out the last line break, so a command pasted into a terminal waits for you to run it.
- Search and jump to workspaces directly from the command palette (`Ctrl+K` / `Cmd+K`) by workspace name, folder name,
  or `workspace` / `workspaces` / `ws` keywords, or browse them on the new **Workspaces** filter shelf. Choosing a
  workspace opens its latest active chat, or starts a new draft in that workspace when it has no active chats.
- A composer part can show a panel above the message of a new chat too: `DraftPanel` (`omfp.composer`).
- Persistent SQLite FTS5 full-text search index for `threads.search` across both Pi sessions and native journals (skipping
  unchanged files and supporting multi-term queries across messages, titles and workspace names), paired with Command-K
  palette recency ranking, harness/folder metadata indexing, workspace + relative age beside conversation snippets, and
  progressive scroll loading.
- Right-click a web address in chat to open it in your system browser or copy the link. This also works for
  plain URLs in prompts and inline code.
- Queue backlog visibility across chats: `ThreadSummary.queue` tracks each thread's live queued count, rolling 5-minute
  enqueue vs drain counts, oldest waiting time, and `lagging` state across Pi and native hosts (`threads.list`,
  `thread_upserted`); the threads list shows per-row queue badges and a falling-behind filter bar when any chat falls
  behind, and `:backlog` / `:lagging` (`threads.backlog`) ranks queued chats with lagging ones first.
- An Android app for phones and tablets (`android/`), which does what the iOS app does: it asks for the address of
  your omfp, signs in through the browser's sign-in window, and on a tablet opens chats in windows of their own that
  come back to their chat. It draws `omfp:web`, the built-in browser and every widget's `WebView` as real web views,
  where sites that refuse to be framed show too, and lets their pages use a passkey of a sign-in service that names
  the app. `android/README.md` says how to build it and what such a service publishes.
- A view as an Android app of its own. Describe a view in a small file (its workspace, its id, a title, and where
  wanted the server, a colour for the icon and whether omfp shows around it), and `just views <build>` in `android/`
  makes one signed app per file: a few hundred kilobytes each, with its own icon and name beside omfp's, opening on
  that view. An app built with its server's address asks for none. `android/README.md`, "A view as an app", has the
  lines of a description and what each app needs from a sign-in service.
- The iOS app on an iPad: open chats in windows of their own, side by side, with **Open in a new window** in a chat's
  menu or `:openwindow` (also in a browser and on the desktop). Every window comes back to its own chat after a restart.
  With a hardware keyboard Enter sends and the key hints show; ⌘N opens another window, ⌘R reloads.
- In the iOS app, a page shown inside omfp can use a passkey of a sign-in service that names the app; iOS refused
  every passkey there. `ios/README.md` says what such a service publishes. Other sites are still refused, by iOS.
- Attach any file to a message, such as a zip, a PDF or a log: pick it with the plus button, paste it or drop it. omfp
  keeps a copy of up to 2 GiB on the daemon's machine, in `uploads` of its data directory, and tells the agent where it
  is. Only images could be attached before. Copies stay until you delete them.
- Zen mode (`window.zen`, `:zen`, `Space Z`, `Alt-z`, and in the command palette): hides peripheral chrome (left
  column, mode line, phone area bar, headers, side panes, tab strips and composer hints) so meaningful I/O fills the
  window, persisted per browser, with sideways palette swipe anywhere in the main area and a subtle floating `⋯`
  command trigger on touch screens.
- Tag chats with **Tag thread** in the command palette or `:tag favourite work`, and take tags off with `:untag`. Search
  for `#favourite` in the palette or the thread filter to find them; searches without `#` ignore tags. In the palette
  `#` used to list views: use its **Views** filter for those.
- Compact Winamp-style chrome across desktop and mobile: slimmer control, bar, tab and composer heights, folded
  single-bar draft header on phones, and rarely-clicked controls (view picker, messages button, side-panel toggle
  `side.toggle`/`:side`, draft swarm button, desktop header approval/tools chips) tucked into the universal command
  palette and `⋯` popover.
- Choose the model and reasoning effort of any chat in the message box: one button shows both, on desktop and phone.
  Claude Code, Codex and Antigravity accounts list the models their own CLI offers, each with its own efforts. Pick
  before the first message or change them later; they are kept with the chat, and the next new chat on that account
  starts with them. This replaces the pickers in the chat header and its `⋯`. `:model` opens it.
- Offer a harness profile in every workspace with `workspacesIn` in `harnesses.json`, new workspaces included. `prefer`
  orders the account menu and picks the profile a new chat starts on. `overlays` changes that order per workspace.
- Ways of working, such as DevOps and FinOps: `ctx.modi.define` in your `init.ts` gives each its own views and keys over
  the same threads and data. Switch in the command palette, on each device on its own, or open one with
  `omfp desktop --modus <id>`. Agents, scripts and jobs switch a window with `windows.run`.
- omfp can change itself. `omfp evolve` turns an edited checkout into the running version: it checks the types, builds
  the windows and tries the daemon first. Changes to the windows reach every open device at once, phones included.
  Changes to the daemon restart it when nothing is running, or on **Restart now**. **Undo** and `omfp evolve --undo` go
  back, and a version that does not run is taken back by itself.
- An app for iPhone and iPad (`ios/`): it asks for the address of your omfp, signs you in with a passkey in the system's
  sign-in window when something in front of omfp asks for it, and shows omfp full screen.
- Choose Pi, Codex, Claude Code or Antigravity for a new conversation. A reply stays with the original session and
  account. To switch, hand off selected text to a new linked thread.
- See which sign-in each harness uses before choosing an account. The provider picker and
  `:login` are for Pi. Claude Code, Codex and Antigravity each use their own CLI profile.
- On macOS, keep your login home for Keychain and give each Claude profile its own private
  `claudeConfigDir`. Upgrade the daemon before adding this optional field.
- Start the daemon with `--no-pi` to use only native profiles. Keep the agent's own tools or
  give Codex and Claude Code access to omfp workspace tools and live plugin changes.
- Start a swarm with selected accounts on one or more machines. New tasks can use free slots elsewhere.
  Choose supervised access or Full YOLO for the run. The optional `defaultFullSwarmsIn` list in
  `harnesses.json` preselects Full YOLO for exact workspace paths. Choose accounts each time. Full
  access can affect anything the operating system user can change.
- Optionally require review and a combined test before a swarm pushes to a configured branch. See the
  tested commit, any blockers and whether the push was confirmed. You can allow one repair attempt.

- `:login` and the provider picker also take API keys, for providers without a browser login: `:login google` asks for a
  Gemini API key.
- Desktop web pages ask before using the microphone or camera, with an option to remember the choice for that site.
- Desktop `WebView` widgets can reserve shortcuts with `shortcuts` and `onShortcut`, even when a cross-origin child
  frame has keyboard focus. Other keys stay with the page; widget scripts and messaging remain top-frame only.
- Desktop `WebView` widgets can show one page in every window with `instanceKey`: the focused window shows it, moving it
  there without reloading (a video plays on), and the other windows show a live mirror of it. `close()` on the handle
  closes such a page at once.
- Open a workspace view without a thread or draft with `:app-standalone` or `omfp desktop --standalone`.
- Set subagent thinking effort to `minimal`, `xhigh` or `max` with `task.effort`, subject to the model's supported levels.
- The home-manager module runs the daemon on macOS too, under [SystemL](https://github.com/cognivore/systeml). Without
  SystemL, `services.omfp.enable` on macOS now fails with an explanation instead of silently installing no service.
- On macOS the home-manager module also copies `omfp.app` to `~/Applications`, so that Spotlight lists it. An
  `omfp.app` you put there yourself stays. The Nix package seals the app with an ad-hoc signature before copying it.
- Draft: an installation can name the trunk it belongs to, and its daemon then keeps itself on it. Put
  `{ "version": 1, "trunk": { "url": "https://example.com/omfp.git", "ref": "main" } }` into `installation.json` in the
  config folder. The daemon looks at that branch every five minutes, makes a release of its head and applies it like
  any release: windows at once, the daemon when nothing is running, the version before back if it does not start. Land
  a change and every machine that follows the trunk takes it, also one that was off meanwhile. Without the file
  nothing changes.
- `omfp evolve` measures the checkout against the trunk first, where one is named. It refuses a checkout that is not
  clean or whose commit the trunk does not contain, and says what it found. `--unlanded` makes the release as a trial,
  which the daemon takes back when the trunk moves or after `trialHours` (four by default). Each release records the
  commit it was made from, and `omfp evolve --list` shows trials, the trunk's last head and why a head made no release.
- A daemon run as a service moves to a newly installed version by itself once nothing is running. Set `OMFP_INSTALLED`
  in the service's unit to the `omfp` command the service starts, or name it per host under `installed` in
  `installation.json`. `omfp call releases.follow` looks at the trunk and the installed version now.

### Changed

- A new Pi chat starts with the default model saved in Pi's `settings.json`, else one of the providers you logged in to,
  instead of always Claude Opus 5.6.
- The most recently created or active chat now pops to the top of its workspace's thread list and brings its workspace
  to the top of the sidebar (with manual drag/keyboard reordering preserved); new drafts open at the top of their
  workspace, and the `Space /` thread picker lists most recently updated chats first.
- Each workspace's new-thread `+` button now sits directly in its header row beside its name (always visible on
  desktop, web and phones, even when the workspace is collapsed) instead of below all its threads.
- A message you send appears in the conversation at once, marked *Sending…*, until omfp has accepted it.
- The chat shows an agent's work as colored squares, with every harness: one for each thought and one for each second of a
  tool call, whether or not its input and output were recorded. The last one blinks while the agent works. Press a square
  to see what it stands for. **Show I/O** in the command palette (`:io`) brings back a card for every call, and **Open
  Thinking beside the chat** (`:thinking`) shows them all in a tab of their own.
- The small squares of finished native tool calls touch and form one horizontal line that wraps when full. Claude
  Code's hidden thinking no longer leaves a blank row in the conversation or splits the line. Tap near a square or move
  a finger along the line to see which tool each one stands for.
- When omfp stands behind a server that asks for a sign-in, a window whose sign-in expired says so and offers
  **Sign in** instead of reconnecting for ever, and the app installs from there.
- On a phone or a weak network, a window notices within about half a minute that its connection died in silence, and
  reconnects at once when it comes back to the front or the device is online again.
- An adopted desktop popup covered by omfp's UI (a picker, a dialog) now shows a live mirror of itself instead of a
  still capture.
- Updated Pi to 1.11.0. GPT-6.3 Astra is available through OpenAI and OpenAI Codex with thinking always on; Claude
  Opus 5.6 and Claude Sonnet 5.6 through Anthropic. New threads now use Claude Opus 5.6 by default.
- Choosing a file from the composer's `@` completion inserts its plain path, without the `@`: Pi's file tools now
  read a leading `@` as part of the file name.
- A login whose provider recommends a sign-in method (Radius: the browser) uses it without asking first.
- Codemode scripts no longer wait for MCP servers before starting. A call or lookup that names a connecting server
  can wait for its tools, including with omfp's default `direct` exposure. Pi extensions that relied on Codemode's
  `reachesTools` to register tools late must declare them with `pi.registerPendingNamespace()` instead.
- Pi now names the active model in the system prompt and updates that section when the model changes.
- If a saved built-in model was removed, the thread can automatically switch to the latest usable release in the same
  recognized model family and provider, if it is newer. Models still in the catalog are not upgraded. Retired
  aliases such as `radius/balanced`, `radius/cheap` and `radius/precise` have no inferred successor: the thread stays
  readable but does not send anything to a model until a replacement is selected. Update defaults that name retired
  models, including the daemon's `--model`. A model saved from `agents.model` at thread creation is eligible for this
  migration, but the setting itself is not rewritten. A replacement keeps the saved thinking level where supported.
- The home-manager module no longer restarts the daemon at a switch, which cut every running chat. The unit carries
  `X-SwitchMethod=keep-old` and names the profile's `omfp` as `OMFP_INSTALLED`; the daemon moves to the new package by
  itself once nothing is running. To move at once, press Restart now in a window or restart `omfp.service`.

### Fixed

- Scrolling up in a chat on a phone no longer jitters, jumps back to the bottom, or hits a false top mid-history.
  Stale iOS scroll events from earlier auto-follows no longer unpin the chat on load; holding a finger on a streaming
  reply pauses auto-follow until release; a small upward drag near the bottom resists thumb-lift wobble; content-aware
  row height estimates keep virtualized touch scrolling smooth across long unmeasured messages; and scrolling up no
  longer triggers per-frame re-renders while still restoring your reading position across thread switches.
- On an iPhone you can select text, copy and paste. Hold a word to select it and get the menu with Copy; hold the
  message box or a field in a dialog to get Paste. omfp used to cancel a touch as soon as the finger drifted a fraction
  of a pixel, which also lost some taps on the message box.
- Stopping a Pi turn (`thread.abort`) no longer loses queued steering or follow-up drafts when a background job or
  subagent finished during the turn, or when an abort races with an in-flight steer. Aborted settlements record held
  job completions without launching a follow-up turn, defer pending subagent deliveries, drain drafts queued during
  teardown, and disable the Stop button while the abort is in flight.
- `omfp evolve` no longer fails its type check ("Subsequent property declarations must have the same type") when the
  data directory is reached through a symbolic link, as anything under `/tmp` is on macOS.
- Starting a chat now shows one row throughout startup. Your first message and attachments stay visible while the
  agent starts. If startup fails, you get the draft back. If an accepted chat disappears before it opens, the draft
  reminds you to check your threads before sending again.
- On desktop, returning to a pending first message lets you type a follow-up as soon as the chat opens.
  Moving to another field while the chat loads cancels that focus change.
- On desktop, a failed send or a lost reply no longer puts the error notice over the Start or Send button.
- Open windows waiting to reload after an `omfp evolve` update no longer break with missing `omfp/sdk` or `omfp/kit`
  export errors (such as `Init file the user's init.ts failed … does not provide an export named 'focusComposer'`).
  Outdated windows—and reconnecting windows before `index` confirms the restarted daemon's release—now keep their
  already-loaded init registrations and rendered widgets intact until reloaded instead of importing modules built for a
  newer bundle.
- An icon button spins while it is busy, as other buttons do (`isPending` of `IconButton`, `omfp/kit`).
- A long chat read far above its end no longer turns into `Widget omfp:chat failed` (React error #185) when it is
  hidden, as on a phone by switching to **Side** after a change of view or tab. Messages out of sight keep the
  heights they were measured with.
- Right-clicking highlighted text in a chat and choosing **Copy** copies just the selection, even if the reply
  changes while the menu is open.
- Long Codex, Claude Code and Antigravity turns can keep working past 4,096 tool calls. Codex also stays connected
  past 8,192 completed items. Long Antigravity replies and permission sequences no longer cut off a turn.
- Reopening a long native chat validates each saved message separately so the size of the combined history no
  longer prevents a follow-up.
- During bursts of tool activity, native chats let the daemon catch up while staying responsive to Stop and
  heartbeat checks.
- A phone can always open the command palette. When the bottom bar is covered by the keyboard, left out by an init file or
  fails to load, a small button for it shows at the edge of the chat.
- Large message queues on phones (especially above an open on-screen keyboard) no longer collapse the transcript, crush
  the composer box onto its action bar, or wrap `follow-up` tags onto two lines: the queued-message list stays bounded
  and vertically scrollable, protects the composer's minimum input and action bar height, and shows a collapsible
  summary header with pacing when 4+ messages wait or the chat is falling behind.
- Scrolling back up in an active chat no longer jumps or snaps back to the bottom as replies stream, settle, fold tool
  calls, or resize: slow/touch upward scrolls unpin reliably, shrinking content or virtualizer height adjustments no
  longer re-pin an unpinned chat, streaming rows keep their key and measured height when they finish, switching threads
  keeps only measured row sizes, and folding rows above the viewport keeps the visible message in place.
- Reloading one of several windows or tabs opens its own chat again, not the one chosen last in another window.
- On an iPad, no empty strip is left above the on-screen keyboard.
- In the iPad app, the system's window buttons no longer cover the chat's title.
- An iPhone's or iPad's keyboard no longer capitalises commands typed on the `:` line, which then named no command.
- A message you sent no longer stays behind in the message box. When the connection dropped before omfp's answer, the
  text came back and stayed even though the message had arrived: it now leaves the box as soon as the chat shows it. On
  a touch screen, a sent message that the keyboard or dictation puts back into the empty box is dropped.
- **Exit Zen mode** and **Enter Zen mode** in the command palette work with one tap. On a phone, leaving Zen that way
  seemed to do nothing. Commands and pickers that open the `:` line now show it in Zen mode.
- Opening or returning to omfp on a phone no longer flashes widget or init load warnings when cached modules are
  missing, the connection is still waking up, or a sign-in before the daemon has expired: only an expired sign-in
  shows its banner, previously rendered widgets stay put, and deferred modules retry once recovered.
- On phones, a pinch or a double tap no longer zooms the whole app. Images still zoom.
- On phones, Enter always makes a new line. On an iPhone it sent the message at the start of a sentence.
- On phones, short messages no longer cover the send button and the tab bar.
- On an iPhone, opening the keyboard no longer pushes the conversation off the screen and leaves an empty area under
  the composer, and dragging the page no longer moves or bounces the whole app.
- The message field of a new thread is no longer pushed out of sight when a phone's keyboard opens.
- A conversation at its end stays at its end when a phone's keyboard opens or closes.
- Typing on a phone held sideways: the composer stays in view above the keyboard instead of leaving the screen.
- While you type on a phone, the bottom bar (Threads, Chat, Side, Commands) leaves its row to the conversation.
- A window the daemon refuses for its protocol version now says that reloading it loads the app that fits the daemon.
- The desktop shell no longer writes the access token to its log when the system cannot open the daemon's page in a
  browser.
- A message whose answer was lost (a dropped connection, a thread that did not answer in time) is no longer reported
  as `Message not sent`: the window says it may have been sent and to look at the thread first.
- The daemon refuses to open a store with newer migrations. Older builds can report a missing `threads`
  table on an upgraded directory. Use the pre-upgrade backup to roll back.
- Outside `yolo`, an agent is now asked before `mcp.test`, `mcp.tools` and `workspaces.check` (they start MCP servers
  or load init files) and before a card that brings its own code; a question for a protocol call shows its params.
- A session whose saved messages hold content in a shape omfp does not know no longer breaks the thread's state: the
  message is kept as it is.
- A thread's or workspace's host that keeps crashing is no longer started again by every use of it: after three
  restarts within a minute it stays failed, says why, and is tried again once a minute has passed.
- One workspace can no longer stop the whole daemon: a widget declared at a path the daemon may not look at, or any
  message of a host the daemon cannot take, now fails at most that workspace's or thread's host, which restarts.
- On macOS the Nix package's desktop app is named omfp in the Dock, the menu bar and permission dialogs, not Electron.
- Desktop `WebView` pages report `userGesture: false` for windows a script opens without the user's input, and such
  a `window.open` no longer becomes a popup with its opener.
- The first run's welcome shows an API key's entry in `auth.json` as the JSON it has to be, not as a `NAME=…` line.
- Stopping or restarting a thread while Pi refreshes an OAuth login no longer loses that login: the thread waits up
  to 20 s for the new token to be saved. A daemon stop now forces its exit after 25 s instead of 10 s.
- Links in replies and Markdown that cannot open anything (`local://`, `pr://`, anchors, paths where nothing opens
  files) show as plain text instead of dead links. Links to absolute paths and `file:` URLs in replies open the file.
- An edit card links to the file Pi actually edited when Pi matched another spelling of the path.
- Zooming a long PDF, or resizing it to fit, keeps the same page and spot at the top instead of drifting by the
  gaps between pages.
- A PDF tab selected again after another tab shows its pages at the same zoom and position instead of failing with
  `Cannot read properties of null (reading 'sendWithPromise')`. A PDF page that cannot be read or drawn says why,
  and the other pages stay readable.
- Fullscreen buttons in embedded desktop web pages (not adopted popups), including video players, now work by default.
  Pages still cannot enter fullscreen without user activation by default. Removing or hiding the fullscreen view
  restores the window's previous mode, including on macOS during a native fullscreen transition.
- Touchpad pinch magnifies a native desktop web view around the pointer without reflowing the page;
  two-finger scrolling pans the magnified view.

### Security

- Updated Electron to 45.8.2, with the Chromium fixes released since 45.4.1, and Bun to 1.4.5, which fixes a
  use-after-free in HTTP/3 header decoding.
- Updated the JavaScript dependencies with known advisories: DOMPurify, ws, semver, domutils and css-what;
  standardwebhooks no longer brings the affected `@stablelib/ed25519`.

## 0.5.3 — 2026-12-12

### Added

- Register local or other OpenAI-compatible models with `ctx.models.defineProvider` in the user's `init.ts`. They
  appear in the model picker and can be selected in native threads without importing the standalone Pi profile.
  A thread whose saved custom model is unavailable refuses prompts instead of using the daemon's default model.
  Selecting a replacement preserves the saved thinking level where supported and releases any job completions held
  by the running thread. A declared model can think: `reasoning`, `thinkingLevelMap`, `compat` (`thinkingFormat`,
  `supportsReasoningEffort`) and sampling parameters per thinking level choose which levels the thread offers and
  what the server receives for each.

### Changed

- Updated Pi to 1.9.0. Codemode scripts can look up tool signatures with `api()`, and Pi uses a shorter tool
  description by default. The update also brings provider retry, context compaction and repeated OAuth sign-in fixes.
  The Pi SDK's Google AI Ultra subscription sign-in is listed in the provider picker and shows the provider's terms
  link during sign-in. Check [Google's eligible-app list](https://ai.dev/connect); the listing in omfp does not mean
  omfp is approved.
  Custom OpenRouter image models using chat completions now need `openrouter-chat-images` instead of
  `openrouter-images` in Pi model definitions; `openrouter-images` now targets the dedicated images endpoint.
- MCP servers using the stateless 2026-07-28 protocol can connect, report their tool count and reconnect after a
  connection drops. Existing MCP servers can still use their original protocol.
- The model picker shows provider labels, such as a local model being a preset or a draft, and can search those
  labels. Provider rank breaks ties between equally good matches.
- Codex Live opens in a maximized panel with a scrollable two-sided transcript, a compact spectrum, and a toggle
  to dock the call below the written thread.

### Fixed

- A thread with many large images (screenshots read by the agent, for example) no longer leaves its window dark and
  stuck: the thread's images now load on demand over HTTP instead of travelling inside the thread's state, and a window
  that reads slowly no longer loses the daemon's answers and updates. A window whose subscription answer got lost asks
  for it again, and one that falls too far behind reconnects instead of waiting for good. Scripts and widgets reading a
  thread's state find each image's `url` instead of its base64 `data`; the session file and the model's context are
  unchanged.
- Idle windows no longer continuously repaint the logo and shell title gradients. Overflowing chat and mode-line
  titles return to their ellipsis after one round trip at full motion.
- Provider sign-in notices no longer break the login screen on browsers that do not support `URL.parse()`.
- When browser sign-in finishes before a pasted code is needed, the paste prompt closes without cancelling sign-in.
- Generated thread titles now count toward the thread's model usage, including after reopening the session. Forking
  at a tool call keeps its results even if a title's usage was recorded while the tool was running.
- During a live call, the microphone toggle (`:live`) mutes or resumes the existing call instead of ending it.
- Codex Live passes recent spoken context with delegated requests and keeps finished voice turns in the thread, so
  follow-up questions in chat still have context after the call ends.
- Codex Live speaks for the thread in first person without narrating handoffs, answers familiar stable facts without
  opening a thread turn, and docks the voice panel when an approval or other dialog needs attention.

### Removed

- Removed the experimental Claude Dictate and Read Aloud backend, including its dedicated browser login and cookie
  handling. Remove `live.claude` from the flavor options to use Codex Live with an OpenAI login. Existing local
  files are not deleted during the upgrade.

## 0.5.2 — 2026-12-09

### Added

- Opt-in Claude voice uses Dictate and Read Aloud. Its router uses the selected thread's model, answers simple turns,
  can perform a quick web lookup for current public facts, and can delegate with context to the thread. It remembers
  the voice conversation across calls in the same thread. The voice panel stays inside the chat with a split view,
  a scrollable transcript, activity indicators, and approximate playback progress. Playback can begin before
  generation finishes, and the next dictation can retain the first syllables when interrupted. A separate local
  browser handles login; speech connects directly from the daemon. The router is automatic and Dictate generates
  its own conversation IDs; omit the experimental `router: true` and `chatId` settings.
- Both composers have a plus button by the mic to pick local image files. Attachments are removable before sending,
  and unsupported files are reported without discarding the other images.
- The browser home screen and installed view apps reopen from a local cache without waiting for the daemon. Drafts
  can be edited while connecting, and each installed view app still opens on its own view.

### Changed

- The `omfp_call` tool description tells agents when to use the tool, how to filter results, and when to use the CLI.
- Pull request titles must follow Conventional Commits so GitHub's default squash commit message is compliant.

### Fixed

- On narrow phones the composer keeps all actions on one row with touch-sized controls. Short prompts leave more
  room for typing, and activity previews that do not fit are hidden rather than wrapped or cut off.
- Resuming an old omp session no longer blocks new turns on blob-backed images. Requests restore images from the
  former omfp profile when available, or note that they are unavailable, without rewriting the transcript.
- Cut, Copy and Paste in the desktop text context menu use the same editing commands as keyboard shortcuts.

## 0.5.1 — 2026-12-06

### Added

- Telemetry from the kernel and every host reports omfp's and pi's versions on spans, metrics and logs.
- Agents can report progress and an estimated time remaining on running background commands with `job_progress`.
  The estimate counts down in the window. The default flavor asks agents to keep long-running work up to date and
  notify when it finishes.
- Faster thread starts and restarts with `ctx.settings({ threads: { prewarm: 1 } })` in the user's `init.ts`: the
  daemon keeps one spare worker with pi already loaded, but no session open. Off in the core; the default flavor turns
  it on (`threads: { prewarm: 0 }` turns it off again).
- `agents.model` and `agents.thinkingLevel` in `ctx.settings` set the model (`"<provider>/<id>"`) and thinking level
  new threads start with, in the user's `init.ts` for every workspace or in a workspace's `.omfp/init.ts` for that
  one. A thread keeps what it was created with; a model or level chosen for the thread itself still wins.
- The header's context meter shows pi's automatic compaction threshold with a tick and a token count in the tooltip,
  when the running session has a known threshold.

### Changed

- The website and README show how to build a review workflow with Pi and save it in a workspace, with setup links
  before the demo and examples labeled separately from the default view.
- `web_search` works across thread models: it tries hosted search with configured credentials, then providers
  declared with `ctx.agents.searchProvider`. Results name the provider that answered.
- File search, base diffs and path completion now use version control providers from `ctx.vcs.define`. The default
  flavor still provides Git and compares against HEAD. Without a provider, search walks non-hidden files and file
  views do not show a version-control diff. See omfp://docs/init for the provider API.
- **File API migration:** use `root` in place of `repo` in file results, `base`/`baseHash` in place of
  `head`/`headHash`, and `knownBaseHash` in read requests. Use `?rev=base` for raw base bytes and `isVcsRoot` in
  path completions. A custom changes client should call the flavor's `git.roots` via `workspace.call` rather than
  `workspaces.git_roots`. The `omfp:changes` widget's `repo` prop is unchanged.
- File search honors Git's file inventory in nested repositories, and file tabs use the working tree's real folder
  name rather than a workspace link's name. `omfp:changes` discovers roots up to six levels deep; its `repo` prop
  takes a workspace-relative path (use `.` instead of the workspace folder's name for its own repository).
- Short `pr://<n>` and `issue://<n>` reads use the tree containing the thread's working directory instead of guessing
  from top-level folders. In a workspace containing separate projects, add `?path=group/project` or use the explicit
  `<owner>/<repo>/<n>` form.
- The default flavor provides the view switcher, phone area bar and text file previews. Custom inits that reference
  `omfp:views` or `omfp:areas` without the default flavor should load `layoutPlugin` or declare widgets with those names.
  Set `fileViewers: false` to open Markdown, CSV/TSV and JSON/JSONC/YAML as source, without disabling editing, diffs
  or binary previews. The default flavor keeps the previous appearance and previews.

### Fixed

- The header's context meter is back: `thread.state` reports the session's context usage again.
- `workspaces.check` still reports type-check and init dry-run results when no window shows the workspace. It skips
  widget rendering with one diagnostic, keeping completed renders if the last matching window closes mid-check.
- On Linux, an agent command killed under memory pressure no longer stops the daemon's systemd service or desktop
  scope. Agent shell commands are preferred over the daemon by the kernel's OOM killer.
- Reloading init files no longer restarts unchanged job services or services with description-only edits. Declared
  job runs stopped by omfp record why, and `omfp:jobs` shows the reason.
- Views installed as apps get separate web manifests. Opening or installing one keeps its workspace and view route.
- The chat shows a preview again while pi's `edit` tool runs. The preview does not change how edits are applied.

### Removed

- The old MCP sign-in importer is gone. Existing omfp sign-ins are unchanged; if upgrading from an old installation
  that has never imported its MCP credentials, reconnect those servers in omfp.
- Old `lsp` results use the generic tool card instead of a dedicated renderer. Their tool output remains visible.
- Clients should no longer expect `ThreadState.goal` or call `thread.btw`, `thread.goal`, or `thread.fork`.
  Fork threads with `threads.fork`. Declare or remove jobs in an init file with `ctx.jobs.define` rather than using
  the retired `jobs.define` and `jobs.remove` RPC stubs.

## 0.5.0 — 2026-12-04

### Added

- `agents.queue` in `ctx.settings` sets how the messages you queue while the agent works go in:
  `{ steering?, followUp? }`, each `all` or `one-at-a-time`.
- A turn cut by the daemon being killed or crashing (rather than stopped) is now marked interrupted too: after the
  restart the chat shows the interrupted-turn notice with Resume, and `ThreadSummary.interruptedAt` is set, as after a
  daemon stop.
- Downloads without Nix again, built for every release: a Linux x86_64 tarball (the daemon and the web UI), a Linux
  AppImage and a Flatpak with the desktop window, and `omfp.app` for macOS on Apple silicon (`.dmg` and `.zip`, signed
  ad-hoc, not notarized), each with Bun, the daemon, the web UI and the fd and ripgrep pi's tools need. The release's
  installer, `curl -fsSL https://github.com/aciceri/omfp/releases/latest/download/install.sh | sh`,
  installs the tarball under `~/.local` on Linux and the app on macOS, checked against the release's `SHA256SUMS`,
  and updates them when run again. The Flatpak's daemon runs on the host, so the agents' commands use your tools and
  repositories.
- The `:` line lists the commands pi announces for the selected thread (its extensions' commands, prompt templates
  and skills) as `:/<name>`, and the phone's *Commands* shows them under *pi's commands*. Running one puts `/<name>`
  at the start of the composer, before what you typed, for you to send.
- A view with live changes (a mounted or added widget, a closed live tab, `views.set`) carries a `•` in the mode
  line's view tabs, whose tooltip points at `:view-reset`; `windows.state` reports such views with `live: true`.
- omfp remembers where you were across a restart: the live changes to a workspace's views (tabs and panels mounted
  with `views.mount` or `:widget add`, tabs you closed, `views.set`) come back after the daemon restarts, as long as
  the views the init files declare are still the same; and a window reopens on the thread (or the new thread's
  workspace) it showed, with its view and tabs. Reloading the init files still drops the live changes.
- Desktop windows can be told apart from outside: each window of `omfp desktop` is titled `omfp · 1`, `omfp · 2`, …,
  and `windows.list` and `windows.state` give its native window as `desktop: { host, pid, title }`, so a script can
  focus the window manager's window of a daemon window (the entry of the window manager's list of windows with that
  `pid` and `title`) instead of guessing.
- Threads limited to some tools, or to none: `threads.create { tools: [...] }` (and a prompt job's `tools`) gives the
  thread's agent only the tools named, as the model sees them; `tools: []` gives it no tool at all, a system prompt
  saying so and no skills, `AGENTS.md` or omfp conventions, so a thread reading untrusted text (web pages, issue
  comments) cannot be made to act. The list is kept across restarts, copied by forks and children, shown as
  `ThreadSummary.tools`; without `bash` in it a `!command` is sent to the model as text. Unknown names are refused.
- `workspaces.check` type-checks the workspace's widgets too: every widget and window module the init files declare
  and every live widget (`views.mount` code), with the files they import, against the declarations of `omfp/sdk`,
  `omfp/kit` and React, in the same `tsc` run as the init files. A type error in a widget, which the window only
  strips, now shows in the report with its file and line.
- `omfp call <method> [<params JSON> | -]` calls one protocol method on the daemon and prints its result as JSON, for
  scripts outside omfp (which lost the MCP endpoint): `omfp call notify.send '{"title":"Backup","body":"done"}'`.
  It finds the local daemon and its token as `omfp desktop` does (`--connect`, `--token`, `--data-dir` otherwise);
  `-` reads the params from stdin, `--pretty` indents, `--timeout <s>` gives up; exit status 1 for a method error, 2
  for bad arguments, 3 when the daemon is unreachable, refuses the token or drops the connection, 4 on timeout. Only
  the windows `windows.list` lists are ever picked to notify or to run a command in, never a script's own connection.
  See omfp://docs/scripting.
- `REVEAL_WIDGET` takes an optional `instance`: `{ reference, instance, nonce }` shows the one node of a widget whose
  `instance` prop matches (a `views.mount`'s id), so a view holding several tabs of one widget can select a given one
  instead of always the first. Where no node holds that instance, its own tab (or floating panel) opens with
  that `instance`.
- Agents' `read` understands more file types: an init file declares a file reader with `ctx.agents.reader`, and
  `<file>:<selector>` reads inside a file (`dist.zip:src/main.ts`, `shop.sqlite:users`, `package.json:.dependencies`);
  `raw: true` reads the file itself. The default flavor's new `readers` part reads zip and tar archives, SQLite
  databases (read-only: schema, table rows, SELECT queries), JSON and JSON Lines through `jq`, PDF text and Jupyter
  notebooks, each configurable or `false`.
- Live voice tells you when it hears you: once a call connects, a short two-note chime plays. What you say before it
  is lost.
- While a live call runs in the window, its panel takes the composer's place; the composer, with what you had typed,
  comes back when the call ends.
- A view can be installed as an app of its own: `/app/<workspace>/<view>` opens the window on that view alone (no
  threads, no view tabs) every time, with its own web app manifest named after the view, so the browser's *Install
  app* puts it on a phone's home screen next to omfp. `:app` (also in the phone's *Commands*) takes the window to the
  current view's app.
- `:app-full` installs omfp as an app that opens on a new thread of the workspace in the current view every time,
  but keeps the threads and the view tabs (`/app/<workspace>/<view>?full=1`), so a phone's home screen can start a
  new conversation in one tap and still switch threads and views.
- Notifications reach phones: omfp installed from Chrome on Android shows them, and while no omfp window has the focus
  the daemon sends them over Web Push, so they arrive with the app closed or the phone locked (threads that need you,
  fail or finish a turn, agents' `omfp_notify`, widgets' `notify`). Each browser subscribes once notifications are
  allowed; `:push off` stops it there, `:push on` starts it again. The daemon must be running, and pushes go through
  the browser's push service (Google's for Chrome), encrypted.
- One way to notify for everything: `notify.send { title, body, threadId?, url?, tag?, urgency? }` (also for scripts
  and jobs through the MCP server) shows a notice in the focused omfp window, else a system notification and a push to
  the phones; `urgency: "high"` pushes even while you are at the computer. Pressing it opens `url` (e.g. a view's app,
  `/app/Home/messaggi`) or the thread; a newer notification with the same `tag` replaces it. Widgets' `notify` and
  init files' `omfp.notify` take the same fields.
- MCP servers can be tested: `mcp.test { workspaceId, name? }` starts the workspace's servers (stdio and HTTP) afresh
  from the daemon, lists their tools and stops them, answering each one's tool names or its error with the end of a
  stdio server's stderr. `omfp:mcp` offers *Test* on each server and *Test all*, with or without a thread.
- Disposable threads for scripts and jobs: `threads.create { …, ephemeral: true }` (and a prompt job's
  `ephemeral: true`) deletes the thread with its session once its run settled and nothing waits for it (a dialog, a
  background job of its agent, a running child). The left column leaves such a thread out unless it needs you;
  `ThreadSummary.ephemeral` marks it.
- Scripts started by omfp reach it back: the commands of jobs (declared, `jobs.start`, an agent's background jobs) and
  of terminals get `OMFP_URL` (the daemon's address) and `OMFP_TOKEN`, and `omfp call` uses them when `--connect` and
  `--token` are not given.
- Threads created with a tool list show a small wrench in the thread list and the chat header; its tooltip lists the
  allowed tools, or says the thread has none.

### Changed

- `workspaces.read_file` and the raw file route no longer look a relative path the workspace folder lacks up in its
  top-level git repositories: a path is the workspace folder's, and bare or partial names are
  `workspaces.find_file`'s. `ctx.agents.context({ agentsFiles: "top-level" })` is refused now: list the files instead.
- Several messages sent while the agent works (steers) now reach it together after its current step, instead of one
  per step, so a correction sent in two messages is read as one. Follow-ups (Ctrl+Enter) still start one run each.
  `ctx.settings({ agents: { queue: { steering: "one-at-a-time" } } })` brings the old behavior back.
- The transcript's minimap is gone; in its place the default flavor brings a dial of your messages (`omfp:rail`):
  while you scroll a conversation, a small dot shows at the middle of its right edge (on phones it stays pinned
  there). Point at it (or drag on it) and a dial opens: the message you are reading, how far into the session it is,
  and the messages before and after fanned out along an arc, fading out; drag to turn it from message to message, tap
  a label, or use the wheel over it to step one message at a time, and let go to focus it.
  The core only offers the slot it sits in: `ctx.shell.slot("transcriptRail", …)` puts any widget there, which reads
  the conversation and scrolls it through `useTranscriptView()` of `omfp/sdk`. Without the flavor, the chat has no
  rail.
- `:view-reset` now drops the workspace's live changes to its views, also their stored copy, and shows the views its
  init files declare (new protocol method `views.reset { workspaceId }`); it used to set the built-in default view.
- `windows.state` names the origin of a view from the workspace's views manifest (declared in init files, or changed
  live) `manifest` instead of `views_json`. Migration: a script or widget that reads a view's `source` compares it with
  `"manifest"`.
- Scrollbars are thin and follow the theme: the desktop window (Electron) and browsers drawing classic scrollbars
  show a slim rounded thumb on a clear track instead of the wide gray bars.
- The TypeScript daemon is now simply omfp and uses omfp's usual places: data in `~/.local/share/omfp`, workspaces in
  `~/.omfp`, config (`init.ts`, `theme.css`) in `~/.config/omfp`, port 7420; `just serve` runs it. Stop the old Rust
  omfp first. To keep what you had on the side-by-side places, move `~/.local/share/omfp-next`, `~/.omfp-next` and
  `~/.config/omfp-next` over these, or pass `--data`, `--home`, `--config` and `--listen`.
- The desktop app runs on Electron instead of Tauri and the system's WebKit: `omfp desktop`, the tray of
  `omfp daemon --tray`, notifications, the page zoom keys and the colour scheme of the desktop work as before. Web pages
  in widgets now show under omfp's own dialogs and command line without freezing, play H.264 video, and can be found
  in and restyled from their widget (`find`, `insertCSS` of the kit's `WebView`). Agents can drive them with the
  browser plugin's `connect: "desktop"`, through the daemon. The window's web storage moves to `<data dir>/electron`:
  sign in to the sites of your widgets again.
- The desktop app's downloads folder, the permissions of omfp's page and of widgets' web pages, and how long a
  page's popup waits for its widget are settings: `ctx.settings({ ui: { desktop: { downloads, pagePermissions,
  webPermissions, popupWait } } })` in `init.ts`, applied at once in open windows. Without a Downloads folder named
  by the system, downloads go to `~/Downloads`.
- The `omfp` command is TypeScript, run by Bun. The downloads without Nix (tarball, Flatpak, macOS app) are not built
  for now: install with Nix (`omfp`, `omfp-headless`).
- The docs agents read are split into short topic pages: `omfp://docs` lists them (init files, views, built-in
  widgets, the SDK, the kit, cards, jobs, keys, settings, the window, checking, troubleshooting, …) and an agent reads
  only the one it needs, `omfp://docs/<topic>`. `omfp://docs/shell` is now `omfp://docs/window`.
- The README opens with a one-minute video of omfp: an inbox as a deck of cards, a review room for a pull request and
  a video editor, each built by an agent on request (real views, staged data).
- Thinking blocks show their section title without opening the block, including OpenAI's short summaries. Open a
  block to read the full text with Markdown formatting.
- On a phone, a long press on a message or a file no longer opens omfp's menu: it selects text, with the phone's own
  copy and share bar, and on a thread it only starts dragging the thread. Fork from here stays as the message's
  button, a thread's archive, copy and export in its `⋯`; on a computer the right click works as before.
- Finishing an OAuth sign-in from a browser on another machine: paste the address the browser ended on where pi asks
  for it (the login's prompt, or `/mcp reauth`'s). The separate "Paste the address your browser ended on" field under
  opened URLs is gone.
- omfp's default places follow `XDG_DATA_HOME` and `XDG_CONFIG_HOME` when they are set: data in
  `$XDG_DATA_HOME/omfp`, config in `$XDG_CONFIG_HOME/omfp`, in the daemon, `omfp desktop`, the tray and `omfp call`.
  Without them nothing moves (`~/.local/share/omfp`, `~/.config/omfp`). The home-manager module passes home-manager's
  XDG directories to the service when `xdg.enable` is on; for the plain systemd unit, import the variables into the
  user manager if your session sets them.
- Each desktop window's title shows its thread (or view) before its number, e.g. `Fix the parser — omfp · 1`, and
  follows it live; `windows.list` reports the current title, so scripts matching windows by pid and title should read
  it right before matching. Browser tabs show the thread's title too.
- A thread reconnects an MCP server whose connection dropped by itself, without waiting for a call: after 1 s, then
  twice as long after each failure (at most 30 s), showing the server `connecting` during an attempt and `failed` with
  the error in between.
- `windows.check_widget` checks the widgets your init file declares too, also in a window with no workspace;
  `workspaceId` is now optional and the name resolves as the window resolves it.
- `workspaces.check` also renders the live mounted widgets (`views.mount` code, `widgets.copy`) out of sight and
  reports their errors under "Widgets", each named by its mount id.
- The jobs widget's button opens `.omfp/init.ts`, where jobs are declared with `ctx.jobs.define`, and messages no
  longer name `jobs.json`, `keymap.json` or `views.json`.

### Fixed

- Agents no longer block their thread in `task_wait` or `job_wait` just to keep working: a run that ends with open
  todo items while its subagents still run gets no "continue working" reminder (as already with its background jobs),
  since their results arrive as messages; the descriptions of `task_wait` and `job_wait` and the agent's conventions
  say to end the turn instead and to wait only when the very next step needs the result.
- A thread in a workspace holding many repositories no longer overflows its model's context window with copies of the
  system prompt. Agents now load only the workspace's `AGENTS.md` (`ctx.agents.context`'s `agentsFiles` is now optional,
  `"self"` by default; `"top-level"` is gone) and are told to read a repository's or folder's own `AGENTS.md`
  before working there; each content loads once. When a prompt section changed (an `AGENTS.md` edited) the model's
  request carries the current prompt once instead of every earlier copy of the section as well; the session keeps its
  history as it was.
- A reply that overflowed the model's context window, which pi then compacted and sent again, now shows the quiet
  note *The request exceeded the model's context window: compacted and retried* instead of a red error. The
  compaction's row and `:compact`'s toast mark pi's token counts as estimates (`~202k → ~123k tokens`), and the row
  shows the provider's own count of the context before it when the last reply has one.
- An agent archiving, deleting, stopping or restarting its own thread through `omfp_call` no longer hangs on that
  call until `No result provided`: the call answers, the agent ends its turn, and only then does its thread's process
  stop (or the thread go, or restart).
- An MCP sign-in made in a thread (`/mcp login`, *Reauthorize* in the MCP widget) now holds for widgets too: threads
  kept MCP credentials in `~/.pi/agent/mcp-auth.json` instead of omfp's `<data>/pi-agent/mcp-auth.json`, so
  `mcp.call`, `mcp.tools` and the widgets built on them asked to sign in again, and the two copies drifted apart at
  each token refresh. On its first start the daemon imports the sign-ins it finds in `~/.pi/agent/mcp-auth.json`
  (or the `PI_CODING_AGENT_DIR` it starts with) that its own store lacks or holds older, so you need not sign in
  again; that file is left as it is. Threads also run with `PI_OFFLINE` now, as the daemon meant.
- The version at the bottom of the window (and in `system.hello`) is omfp's release version again, not `0.1.0`, the
  daemon package's own.
- What agents read about methods, protocol types and docs describes this omfp, not the old one: `jobs.define` and
  `jobs.remove` say they always refuse (jobs are declared with `ctx.jobs.define`); `jobs.enable` (and `:job-enable`,
  `:job-disable`) says its change lasts only until the daemon restarts or the job's declaration changes, also in
  omfp://docs/jobs; `thread.state`, the `auth.*` and MCP methods, approval modes, thread sessions, the views topic and
  the keymap no longer mention omp, `views.json`, `jobs.json` or `keymap.json`.
- A window with no thread selected no longer shows "Unknown widget omfp:canvas" in the default view's side panel,
  nor does one whose workspace is still loading: the widgets your init file declares (the default flavor's canvas,
  terminal, jobs, …) now reach every window, workspace or not, and a workspace's own widget of the same name still
  wins.
- Closing the tab of a widget your init files declare no longer removes it from the view in every window: it is
  hidden in that window only. The `↺` button at the end of the tab bar, `:tabs-restore` or `:view-reset` bring it
  back, and so do revealing its widget or running one of its commands with `windows.run` (`viewer.open`), so
  scripts relying on the widget keep working. Tabs of mounted or added widgets still close for every window.
- `windows.run` of a widget's command (`viewer.open`) no longer answers `unknown` when that widget's tab is not
  the selected one of its tab bar (a file tab selected over it, for instance): the window selects the tab,
  waits for the widget to register the command and runs it. If the window shows another workspace, thread or view
  meanwhile, it answers `unknown` rather than run the command there.
- Revealing a widget in a tab not selected inside another tab not selected selects both, not only the outer one; on
  a phone it also picks the cell tab of a row or column holding it.
- The mode line's view tabs and the view picker list the views in the order the init files declare them, no
  longer alphabetically by id: the user's init file's views first, then the workspace's, then those of evals; a view
  declared again (a workspace redefining the user's `default`) keeps its place, and a view `views.mount` creates comes
  last. Without a `default` view, the first declared one opens. A `views.transform` that only reordered the views can
  go.
- Live voice no longer lets its unasked talk through when you start speaking: right after a call connects the voice
  often says something on its own ("Mm-hmm…"), and the window let the rest of it play as soon as you spoke. It now
  stays silent until the voice answers you, and the live panel no longer shows it speaking meanwhile. Its words are
  no longer shown in the panel nor kept in the thread's voice conversation either.
- Live voice's spoken lines wrap instead of being cut at the panel's edge; a long one shows its latest 5 lines.
- Live voice plays 7 dB louder on phones, levelled so that louder replies do not clip. On Android, Chrome
  plays a call's audio at the call volume: the volume keys during a live call set that one.
- Killing a terminal, or stopping, archiving or deleting the thread whose agent started it, now ends a program that
  ignores the hang-up: whatever still runs after 2 s is killed outright. `daemon.terminalHangUpGraceMs` in your init
  file sets that wait.
- Opening a long conversation no longer makes the window reload its whole history over and over.
- Copying a widget your workspace declares, whose file is not named `index`, makes the copy the live widget.
- Deleting or archiving a thread whose stopped subagent still runs a background job asks what to do with it, instead
  of deleting the subagent and killing its job.
- Sending a very large message no longer stalls the daemon while it notes the text for the thread's title.
- Deleting a thread but keeping its subagents running no longer deletes the `local://` files they share with it; they
  go with the last of them.
- A thread whose subagent still runs can no longer be moved to another workspace.
- A prompt job that reuses its thread starts a new one once you archive the old one, instead of working on in the
  archive without notifying you.
- `thread.mcp_servers` and `omfp:mcp` no longer show a running thread's MCP server as `configured` while its session
  is still starting it (a slow `nix run` server took minutes) or after its connection closed: it is `connecting`, then
  `connected` or `failed`, and a stdio server's error ends with what it wrote to stderr.
- A shell slot your init file fills with a module (`ctx.shell.slot("left", "./my-column.tsx")`) shows in windows with
  no workspace, and in workspaces that fill no slot of their own.
- Type-checking a widget that uses `omfp/kit` no longer fails on the kit's stylesheet imports.
- A widget's `WebView` no longer reports `onLoad` for the blank page it starts on, before its own page loaded.

### Removed

- Protocol fields the daemon never sent: `ThreadSummary.restartPending` and `RestartReason`,
  `ThreadSession.sessionModel`, `ViewsState.error` and `keymapError` (and the `error` of `views_manifest` and
  `views_keymap`), `ErrorBody.ompCode`; with them the chat header's and `omfp:mcp`'s held-back restart button and the
  workspace keymap error banner, which never showed.

## 0.4.11 — 2026-12-01

No changes to omfp itself: the same app as 0.4.10, released from a commit whose whole test suite passes (two tests of
0.4.10 failed now and then on CI, among them the one for the sign-in popups).

## 0.4.10 — 2026-12-01

### Added

- Widgets can open a web page's links to new windows themselves: the kit's `WebView` takes
  `onOpenWindow({ url, userGesture })`, called for `target="_blank"` links, middle and Ctrl clicks, the context menu's
  "Open Link in New Window" and `window.open` instead of loading them in the same view (desktop app only). A browser
  widget can open them in a new tab; `userGesture` is `false` for a script's `window.open` without a click.
- On Linux, sign-in popups work in widgets' web pages ("Continue with GitHub", "Sign in with Google" and the like):
  a page's `window.open` from a click gets a view of its own that keeps `window.opener`, so the popup can hand its
  result back and close itself. The kit's `WebView` hands it to `onOpenWindow` with a `popup` token; a `WebView`
  given `popup={token}` shows it (a browser widget's child tab), and its new `onClose()` says when the page closed
  itself. On macOS such a `window.open` still comes as a plain link.
- On Linux, the desktop app answers every right click on its own UI with omfp's menus instead of WebKit's (Back,
  Reload and the like): text fields get *Cut*, *Copy*, *Paste* and *Select all*, selected text *Copy*, and places
  without an omfp menu none. Shift-right-click still opens WebKit's menu; browsers and the macOS app keep theirs.
- On Linux, a right click in a widget's web page (`WebView`, `omfp:web`) in the desktop app opens omfp's page menu
  instead of WebKit's: *Cut*, *Copy*, *Paste* and *Select all* where they apply, *Open link in browser* and *Copy
  link* on a link, *Copy image address* on an image, *Back*, *Forward* and *Reload*. Shift-right-click still opens
  WebKit's menu.
- `ask` forms can ask quick yes/no questions as a deck of cards (omp 19.4's `<booldeck>`), one card at a time with its
  pictures and diagrams: answer with Yes / No / Skip / Undo, the keyboard (→ ← ↑ ↓) or a swipe. Forms also draw
  Mermaid diagrams and show `<mark>` text highlighted.
- `:voice` and `[ui] live_voice` offer omp 19.4's 26 live voices (17 new, such as `aube`, `marin`, `viola`).

### Changed

- omfp runs omp 19.4.0 (from 19.2.0). Highlights from omp's changelog: subagents no longer start subagents of their
  own by default (`task.maxRecursionDepth: 1`), logging out also signs the login out at providers that support it,
  MCP servers connecting mid-conversation no longer rewrite the system prompt, `bash` results end with bracketed
  notices (`[exit code 3]`), and omp no longer reads other agents' user configuration. System prompt overrides and
  command templates in your omp configuration now use omp's Jinja-like syntax: see omp's system prompt guide.
- The MCP servers panel lists exactly the project configs omp 19.4 reads: `.omp/`, `.claude/`, `.codex/config.toml`,
  `opencode.json[c]` and `.opencode/`, then the root `mcp.json` and `.mcp.json`. Cursor and VS Code configs are no
  longer listed (omp stopped reading them in 19.3); widgets can call remote MCP servers of Codex and OpenCode configs.
- omfp's own omp keeps its logins unencrypted (`OMP_AUTH_ENCRYPT=0`), as before: omp 19.4 would otherwise encrypt a
  new credential store and MCP servers could no longer use their logins. A login that is still encrypted now fails
  with a clear message instead of being misread. Copying logins from your own omp skips the ones it keeps encrypted
  and cannot open, and no longer copies MCP server logins.
- Spoken requests of a live session reach the agent with omp's notice that its final answer is read aloud, so it
  answers in speakable prose.
- The terminal runs on xterm.js 6: its scrollbar is a thin overlay in the terminal's colours, and Alt+Arrow keys send
  the standard `ESC[1;3D`/`ESC[1;3C` instead of acting like Ctrl+Arrow (bind them in your shell to jump by word, e.g.
  `bindkey '^[[1;3D' backward-word` in zsh).
- Threads of a fresh profile start their omps in parallel again: omp 19.4 creates its database safely when several
  start at once.
- A workspace is now just a folder: omfp no longer tells repositories, worktrees and links apart. Every visible
  top-level folder (a symlink to a folder included) is a workspace root passed to omp, so its `AGENTS.md` applies;
  the workspace panel lists those folders. The protocol's `Workspace.repos` is now `folders` (`{ name, path, target? }`),
  and the init API's `omfp.workspace.repos` is now `omfp.workspace.folders` (`{ name, path }`).
- `omfp:changes` runs `git` itself through `useJob`: it finds the git repositories among the workspace folder and its
  top-level folders and shows their branch, ahead/behind, changed files and diffs as before. Copy it with
  `widgets.copy` to change what it shows.
- Removing a workspace deletes its folder with everything in it once it has no threads; linked folders keep their
  files (only the link goes). There is no `force` any more.
- `workspaces.create { link }` accepts any existing directory, not only a repository root.

### Fixed

- On Linux, web pages in widgets no longer refuse to open with "its web process cannot be sandboxed on this system"
  where the sandbox works: omfp's check of the sandbox could fail on a GL context it did not need, and then kept every
  page closed until omfp restarted. A failed check is now tried again after 30 s.
- Live voice no longer fails to start when the thread's title, workspace or conversation contains `{{`, `{%` or `{#`
  (omp 19.4's template syntax).
- Tool cards of commands run through `bash` (`lsp`, `ast_grep`, …) no longer show bash's exit line in their output.
- omp's MCP instruction notices and other `<system-notice id=…>` messages show as a muted system row instead of their
  raw tag; `/schedule` is refused as needing omp's terminal instead of reaching the model as text.
- A root `.mcp.json` next to a root `mcp.json` is listed too.
- On Linux, a new `omfp desktop` window takes the keys at once: until a click in it, keys such as a widget's `Ctrl-l`
  did nothing.
- Web pages in widgets (`WebView`, `omfp:web`) no longer lose their sign-ins when several `omfp desktop` windows are
  open: each window ran in its own process with its own copy of the cookies, and the copies overwrote each other (a
  Google sign-in open in two windows was signed out). Every window of a data directory now runs in the first
  `omfp desktop`'s process with one cookie jar; a later `omfp desktop` opens its window there and still ends when that
  window closes (Ctrl-C closes it), and new windows from a thread link or macOS's New Window open there too.
- On Linux, closing a window while a web page in one of its widgets had the keyboard no longer closes every other
  `omfp desktop` window: the window process aborted on the page's focus change during the close.
- On Linux, a web page in a widget no longer flashes empty when omfp's own UI (a menu, a dialog, the `:` line) opens
  over it: the page hides only once its stand-in image is on screen. That image is now a JPEG instead of a PNG, ten
  times faster to make, so at a display scale of 2 the UI also comes on top sooner (about 105 ms instead of 130).

### Removed

- `workspaces.add_repo`, `workspaces.remove_repo`, `repos.suggest`, `workspaces.status`, `workspaces.diff`,
  `thread.git` and the `workspace/<id>` topic, with the repository suggestions of the path field and `useWorkspace`'s
  `status`. To add a repository, do it in the folder yourself or ask the agent: `ln -s <path> <workspace>/<name>`,
  `git clone <url> <workspace>/<name>` or `git -C <repo> worktree add <workspace>/<name> -b <branch>`; to remove one,
  delete the folder (or `git worktree remove`). Git status and diffs come from `omfp:changes` or your own widget
  running `git` with `useJob`.

### Security

- On Linux, web pages in widgets (`WebView`, `omfp:web`) run in WebKit's sandbox: a site that breaks out of the browser
  engine can no longer read your files (`~/.ssh`, the daemon's token, your repositories). Where the sandbox cannot
  start, for lack of unprivileged user namespaces (Ubuntu 24.04 and later restrict them with AppArmor), the page does
  not open and says how to allow it.

## 0.4.9 — 2026-11-29

### Changed

- The README and the project site show real captures of omfp, a phone one included, in place of the illustrative
  compositions, and the site no longer has the promotional film; the overview says omfp is built for yolo mode and
  that providers' terms are between you and your provider.

### Fixed

- The macOS `install.sh` no longer stops with `version: unbound variable` in a terminal whose locale is not UTF-8
  (the 0.4.8 release's copy was replaced with the fixed one).

## 0.4.8 — 2026-11-29

### Added

- macOS install without the Open Anyway step:
  `curl -fsSL https://github.com/aciceri/omfp/releases/latest/download/install.sh | sh` downloads the app, checks it
  against `SHA256SUMS` and puts it in `/Applications`; release notes recommend it first.

### Changed

- The thread header is one row at every width: title, state, the background count, the model's brain button and `⋯`;
  stop or restart, the thinking level, context use and cost moved into `⋯`.
- Background work shows as a small button with its count beside the model; in the list it opens, each row says
  whether it is a `command` or a `subagent`.

### Fixed

- A workspace whose `views.json` changed from a row to a column no longer stretches the header over most of the
  window, hiding the conversation under it.
- The model's brain button is centred in its square.
- When the desktop app cannot start its daemon (say, data of an older omfp it cannot read), its window says why and
  shows the end of `daemon.log` instead of staying blank.
- With another program on port 7420, the desktop app starts its daemon on a free port at once, without a `cannot
  listen` error in the daemon's log.
- On macOS, `xattr -dr com.apple.quarantine /Applications/omfp.app` clears the whole app without a `Permission denied`
  for each of its web files.

## 0.4.7 — 2026-11-28

### Added

- `Alt-l` and `Alt-h` switch to the next and previous view from anywhere, even while typing, as `Alt-j` and `Alt-k`
  switch threads.
- The right panel can be hidden and shown again with the button at the right end of the mode line, remembered per
  view.
- `:theme` previews the theme or colour scheme you move to in its list; Enter keeps it, Escape goes back.
- The model list ends with `Log in to a provider…`.
- The welcome shows the file where an API key goes (`ANTHROPIC_API_KEY=…` in the profile's `agent/.env`) and a
  `Check again` button that looks for usable models once you saved it.
- The running omfp version sits at the bottom of the threads column, oh-my-pi's in its tooltip.

### Changed

- Hiding the threads column is remembered per view: a view where you hid it shows it hidden again, in every new
  window too, while views where you never changed it follow your last choice.
- The default view's right panel is an empty canvas saying what you can ask the agent to put there, instead of the
  Workspace, Changes, Background and MCP tabs; add any of them back with `:widget add omfp:changes` and the like.
  Workspaces that already have a `.omfp/views.json` keep theirs.
- "+ workspace" is a row at the end of the threads column that opens its field when pressed (or with `Space w`); the
  thread filter shows even before the first workspace.
- The thread header no longer shows the workspace chip; the model is a brain button at the end of the title row, and
  the hide-threads button moved to the bottom of the threads column, where showing them again is.
- View tabs show in the mode line even with a single view; on a phone the current view's name opens the view picker.
- The app names its agent oh-my-pi instead of omp.
- In the desktop app on Linux a login's page opens in your browser by itself, without pressing Open.

### Fixed

- A window opened with `omfp desktop --workspace … --view …` or `--thread …` no longer shows the default view for a
  moment before the one you asked for.
- Cancelling a login's code dialog ends the login instead of asking for the code again.
- Search fields in the desktop app on Linux no longer show a second clear button.

## 0.4.6 — 2026-11-27

### Added

- `omfp desktop --workspace <name> --view <id>` opens a window on a workspace's new thread with the view you name, on
  the local daemon or on another one with `--connect`: a launcher or a key of your window manager can open, say, a
  workspace's browser view straight away. `--view` also works with `--thread`, and `--prompt <text>` writes the new
  thread's first message without sending it. The thread is created only when you send that message. A web page
  address takes the same `#workspace=`, `#view=` and `#prompt=` parameters.
- Right-click menus of omfp's own on messages, files and threads, instead of the browser's: a message offers Fork from
  here and Copy, a file Open and Copy path (also `:copy-path`), a thread Archive or Unarchive, Copy conversation and
  Export, acting on the thread clicked rather than the selected one. `Shift-F10`, the menu key or `:menu` opens the
  menu of the focused item, and on a touch screen a finger resting on it for half a second does. Shift-right-click,
  text fields and selected text keep the browser's menu. Init files (`omfp.contextMenu({ on, items })`) and widgets
  (`useContextMenu`) add items from commands already registered, each run with the clicked message, file or thread as
  its argument; web pages keep the engine's menu.
- Web pages in the desktop app: `omfp:web` shows its page as a native web view instead of a frame, so sites that
  refuse to be framed (Google's sign-in, YouTube's pages, GitHub) show and stay signed in across restarts. While a
  dialog, the `:` line or another panel covers it, the page hides (behind a still picture of it on Linux). The macOS
  app is not tested yet. The web app and phones keep the frame.
- Widgets can build their own browser: the kit's `WebView` is a page alone, with `onNavigate`, `onLoad` and a handle
  to reload it and go back and forward. In the desktop app a widget can also run scripts in the page, like a user
  script, and the page can send the widget data with `window.omfp.post`. Widgets can send the page data too (the
  handle's `post`, heard with `window.omfp.listen` in the page) and hand it the keyboard and take it back (`focus`,
  `blur`, `onFocusChange`); a dialog, the `:` line or a panel covering the page takes the keyboard back for omfp.
- A transcript scrolled up well away from its end shows a down-arrow button over its bottom corner: click or tap it
  (or press Enter on it) to jump to the latest message and follow the reply again. It is touch-sized on phones too.
- Links between threads: a reply can link another thread as `[title](omfp://thread/<id>)`, and agents are told to
  link the threads they mention (one they created, waited on or listed). A click selects that thread in the window (a
  tap on a phone shows its chat); a middle click or a click with Ctrl, Cmd or Shift opens a new window on it, in the
  desktop app too. A link written as the bare id shows the thread's current title and state; a link to a thread that
  does not exist stays plain text. Widgets get the same links with `ThreadLink` from `omfp/sdk`.
- Archived threads are deleted automatically once they have been archived for a week, as a manual delete does; the
  daemon checks at startup and every hour and logs each thread it deletes. Unarchiving a thread restarts its count, and
  a thread whose agent's background commands still run waits until they end. Change the time with `[daemon]
  delete_archived_after` (`30m`, `12h`, `30d`, `2w`, …), `--delete-archived-after` or `:set delete_archived_after=…`
  from a window, live; `never` keeps archived threads. **On upgrade**, the first check deletes every thread archived
  more than a week ago: set `delete_archived_after = "never"` in `config.toml` first to keep them.
- While you scroll a conversation, a minimap shows beside the scrollbar: the whole thread in miniature, with its real
  words, code blocks, headings and tool cards at an eighth of their size (scrolling along on long threads), your
  messages and failures tinted, the open search's matches and the
  focused message marked, and a box where you are. Click or drag on it to jump there; it fades out a second after you
  stop scrolling. Only your own scrolling shows it (wheel, touch, keys, navigation commands, the scrollbar): sending a
  message, the reply moving the view and the jump to the latest message do not. Phones do not show it.

### Changed

- `omfp:web` shows the page alone, without the toolbar (URL, Reload, Open in browser); the kit's `WebFrame` keeps it.
- The `NORMAL` mode is now two explicit modes, shown in the mode line: `THREADS` (nothing focused, or the left
  column) and `VIEW` (the focus in the view). In Threads mode `j`/`k`, `gg`/`G` and `Ctrl-d`/`Ctrl-u` switch threads
  even with the column collapsed or hidden, and `dd`, `za` and the `Alt`-arrow moves act on the selected thread when
  no row is focused; `v` or `Enter` enters the view where you left it. In View mode the same keys go to the focused
  widget (the transcript's messages), `Ctrl-w h/j/k/l` move between panes, `g t`/`g T` between tabs, and `Esc` goes
  back to Threads mode. `Esc` in the composer now leaves for View mode. Migration: `[keymap]` strings and `normal`
  bindings of `.omfp/keymap.json` and init files still apply in both modes (and replace both modes' defaults of their
  keys); bind `j` to `nav.next` in only one mode with the new `[keymap.threads]` / `[keymap.view]` tables or
  `"mode": "threads"` / `"view"`.
- omfp now runs omp 19.2.0 (was 19.1.0).
- An agent's question form no longer blocks Submit on a broken rule (`required`, `pattern`, a number range, a length,
  an email or URL shape), as in omp 19.2: an answer breaking one is flagged under its field as you type and sent
  anyway, and an unanswered required question is sent unanswered, so you can reply to the question instead of
  satisfying it. Submit still holds back an answer omp would refuse, such as an Other answer naming a disabled option.
- Abort while messages are queued keeps a running command going as a background job (omp 19.2); its card shows the
  job and Stop ends it. Without queued messages Abort still ends it with the turn.
- Middle-click a thread in the left list now archives it, as its `×` does, instead of deleting it; on an archived
  thread it still deletes.
- Live voice acts as a relay between you and the thread's agent: it forwards everything but small talk to the agent,
  in your own words and also when in doubt, instead of answering, refusing or claiming work itself, and may name the
  agent when it reports back. It replaces omp's live prompt, which presented the voice and the agent as one assistant.
- The agent knows when a request comes from live voice: each one reaches it marked as relayed by the voice model, with
  the transcript of the voice conversation so far, so it sees what you actually said and not only the voice's wording.
- Live voice knows who it is and where it runs: omfp's voice for your agent, the thread's workspace, its repositories
  and the agent's model, also on a new thread; before, it introduced itself as ChatGPT running in the cloud.
- Live voice now actually knows its role and where it runs in browsers, on phones and in the macOS app: the realtime
  service ignores the instructions given when the call starts, so the window sends omfp's prompt and the workspace
  facts as silent context once the call connects. Before, the voice said it was ChatGPT. The thread's conversation is
  not sent that way: the voice took its old requests for new ones and started answering and forwarding them before you
  spoke. The Linux desktop app, whose webview has no WebRTC, still lacks this.
- Agents know how language servers work in a thread: omp starts them per repository from the daemon's `PATH`, never
  from a dev shell. Without one an agent falls back to text search quietly instead of retrying `lsp` or asking you to
  install a server; ask it why `lsp` finds none and it explains how to get one (installed where the daemon sees it,
  or declared in the workspace's `.omp/lsp.json`).
- Archived threads in the left column are listed most recently archived first, so the thread you just archived is at
  the top of "Archived (N)".
- An agent's `omfp_call` to a read-only method of one workspace (`jobs.list`, `jobs.runs`, `workspaces.mcp_servers`,
  `workspaces.status`, `workspaces.read_file`, …) without `workspaceId` now reads its own workspace instead of failing;
  methods that change something still require it, and their error names the agent's workspace id (#318).

### Fixed

- Live voice speaks the agent's answer as soon as the agent ends its turn, also while subagents or background jobs are
  still running; before, the voice stayed on "working" until the last of them finished (#276, fixed in omp 19.2.0).
- A terminal an agent shows in a card of the chat keeps its size; before, it grew taller without end.
- A thread whose omp dies mid-turn is marked interrupted with Resume, as after a daemon restart: when omp crashes or is
  killed for lack of memory, and when it dies together with the daemon (a signal to the whole process group, a session
  logout), which before left the thread looking idle. Resume tells the agent whether a crash or a daemon restart cut
  its turn (#317).
- Agents are told that their working directory is the workspace folder, not a repository, and to commit with
  `commit.draft(repo=…)` naming the repository; before, their first commit in a thread failed and was retried.
- Typing in the composer on an Android phone gets the keyboard's word suggestions and autocorrect; before, the
  composer told the keyboard to suggest nothing (#352).
- `omfp daemon` started while another daemon runs for the same data directory no longer exits at once, which made
  `omfp.service` (or any supervisor) restart it again and again: it logs to `daemon.log` why it cannot start, naming
  the running daemon's pid and address, waits, and starts as soon as that daemon exits. `--no-wait` keeps the old exit
  for scripts. `omfp desktop` now waits for a daemon that is still starting instead of starting a second one, and the
  daemon it starts exits rather than waits when it loses that race (#348).

## 0.4.5 — 2026-11-25

### Changed

- Every tool card keeps a long body or list bounded, as omp's terminal UI does: while a call is written or runs, its
  diff, code, command, output, page, arguments or a running subagent's output show in a window about 12 lines tall
  that follows the newest lines, with "… N earlier lines" above it; scrolling it up stops the follow until you scroll
  back to its end. Once the call ends, a long body shows its first 12 lines (a file read 10, a diff 40 lines and 8
  hunks, a command's output its last 12, an `lsp` hover 4) and a long list its first items (8 files, links,
  diagnostics, symbols or tasks, with the tasks in progress always shown; 6 matches a file; 2 locations; 3 questions;
  4 subagents), with a control to show the rest, which then scrolls inside the card, at most about a window tall, by
  keyboard too; a search result's excerpt shows at most 3 lines. A `write` preview now shows 12 lines instead of 6
  (#319).

## 0.4.4 — 2026-11-25

### Added

- TeX math: `$…$` in a reply, a subagent's output, a widget or a Markdown file preview is typeset with KaTeX, and
  `$$…$$`, a block between `$$` lines or a ```` ```math ```` block as display math, in the theme's text color, a wide
  formula scrolling sideways. `\textcolor`, `\colorbox` and `\fcolorbox` work; links and images in TeX do not. Prices
  stay text (`$5 and $10`: a `$` opens math only before a non-space and closes it only after one), a block still
  streaming stays code until it closes, and a formula KaTeX cannot parse shows its source in the theme's error color
  with the reason as its tooltip. KaTeX's fonts ship with omfp (#293).
- Tool calls show live while the model writes them: a card fills in from the arguments written so far (the file of a
  `read`, `edit` or `write`, a `write`'s content, a `bash` command, the code of a card or a widget mount, an `ask`'s
  questions, the items of a `todo`, a `task`'s assignments) instead of staying empty until they are complete, and an
  `edit` shows omp's preview of its diff as it grows, or why it does not apply, so you can abort a bad edit before it
  lands. Nothing acts on arguments still being written: their paths open and a card's widget mounts once they are
  complete. A widget mount (`omfp_ui_mount`, `omfp_ui_update`) has its own card, with the mount id and the widget's
  code (#308).

### Changed

- Agents building views, widgets, init-file views and cards are told they must also work on a phone and in a narrow
  window: read `FRAME_LAYOUT`, stack instead of columns, avoid fixed widths and hover-only actions, use touch-sized
  controls, and check the result at a phone width, since the widget check renders only in the focused window's layout.
  The widgets note, the `widget-builder` agent and `omfp://docs/widgets` say so in the same words (#305).
- New thread (`Space n`, `Alt-n`, `:new`, the left column's button) always opens the draft on the workspace's default
  view, instead of the view last chosen in the workspace; a view chosen on the draft stays with the thread created
  from it. A thread never shown in the window, or whose view is gone, shows the default view too: the window no
  longer keeps a last chosen view per workspace (#307).

### Fixed

- An `ask` form whose first control is a radio or a checkbox, shown at the end of a long chat, no longer scrolls the
  whole window out of view with the boring skin or with motion off: the chat scrolls to the form and its first control
  takes the focus, and the window's frame never scrolls (#310).

## 0.4.3 — 2026-11-23

### Added

- A turn cut by a daemon restart (an upgrade, `omfp desktop` restarting its background daemon, Quit) is no longer
  lost silently: the daemon remembers which threads were working when it stopped, and once it runs again their chat
  ends with a notice saying the last turn was interrupted, with a Resume button (`:resume`) that restarts the agent and
  tells it to check what was in progress and continue. Any message you send clears the notice too. Agents see it as
  `interruptedAt` on the thread's summary and resume with `thread.resume` (#264).
- `omfp daemon restart` restarts the running daemon onto the `omfp` you run it with, after an upgrade: the daemon
  stops as on Quit (marking the turns it cuts) and becomes the new build in the same process, with its arguments,
  environment and address, so open windows reconnect and `omfp desktop` waits for it instead of starting a daemon of
  its own. It also works from the shell of one of omfp's own threads, which finds the daemon through `OMFP_DATA_DIR`,
  and under systemd. A daemon of an earlier release cannot restart this way: stop it once and start it again (#282).
- The daemon can run as a systemd user service: the flake's home-manager module
  (`homeManagerModules.default`, `services.omfp.enable = true;`, optionally `tray = true;`) restarts it when it fails
  and whenever the package changes, and the Linux Nix packages ship the unit as `lib/systemd/user/omfp.service`
  (`contrib/systemd/omfp.service` elsewhere). See the overview's [Install](docs/overview.md#install) (#282).

### Changed

- The daemon writes its log to `<data-dir>/daemon.log` however it was started (from a terminal, the session's
  autostart, a service), not only when `omfp desktop` starts it, besides stderr; the file no longer holds colour
  escapes (#282).
- Agents' `omfp_call` of a reading `thread.*` method (`thread.session`, `thread.state`, `thread.mcp_servers`, …)
  without `threadId` now reads their own thread; the other `thread.*` methods still need it, and their error names the
  agent's own thread id (#284).
- omfp now runs omp 19.1.0. When the agent asks you something with its `ask` tool, the whole form shows at once in
  the chat: its explanations, every question, radio and checkbox choices with an "Other" answer, text and number
  fields. Required fields, limits and patterns are checked before the answer goes out, so the agent always gets a
  complete answer; Cancel still dismisses it (#100).
- Tools omp offers as commands of its shell (`lsp`, `ast_grep`, `ast_edit`, `debug`, MCP tools) keep their own cards
  in the chat, and the tool cards keep showing what each call is for, which omp 19 otherwise leaves out of omfp's
  sessions.
- The macOS app needs macOS 14.5 or later: the built-in themes, the matugen template and theme files use CSS
  `light-dark()` for their light and dark palettes (a user theme written the old way still works).
- Copying standalone omp's logins lets SQLite take the snapshot of its `agent.db`, so SQLite may leave `-wal`/`-shm`
  files beside it, as omp itself does.
- The daemon refuses a database from a pre-release omfp build (before 0.1.0) instead of migrating it: delete it, or
  start an older omfp once.
- The file picker (`Space f`) is built like the other pickers: it shows its keys and says when no file matches.

### Removed

- TSX views (`{ "view": "./views/<name>.tsx" }` in `views.json`) and the layout components of `omfp/sdk` (`Row`,
  `Col`, `Tabs`, `Stack`, `Widget`): build computed views with `views.add` in `.omfp/init.ts` instead.
- The user component library: `user:<name>` widgets in `<data-dir>/widgets`, `omfp_component_save`,
  `omfp_component_list`, `widgets.save`, `widgets.library` and `:widget save`. Copy widget folders between workspaces
  instead; `user:init` is unchanged.
- The pre-0.1.0 command ids `theme.set` and `widget` in keymaps and `omfp_window_run`, and the retired
  `omfp:subagents` reference in `views.json` (use `window.theme`, `widget.manage` and `omfp:background`).

### Fixed

- Threads started together right after the daemon's first start (or several title, model and login checks at once on
  a fresh install) no longer fail with "omp did not become ready": omp 19.1 crashes when two of its processes create
  its credential store at the same time, so the daemon starts the first omp of its profile alone.
- A repository without commits (right after `git init`) no longer stops the changes view of its whole workspace: it
  shows its branch and every file as added. A repository whose git status fails for another reason shows that error
  in `omfp:changes` while the others keep updating, and the daemon logs it once instead of every 30 s (#268).
- Refreshing an MCP server's OAuth login asks for the same scope as the original sign-in, as omp 19.1 does, so
  Microsoft Entra servers whose client is also the resource keep working.
- Images an agent shows in the chat appear: a card of `omfp:file` on an image or a PDF gives the viewer a height of
  its own instead of an empty strip, and an image in the agent's reply whose source is a file path
  (`![map](out/map.png)`, relative to the workspace folder, or absolute) loads that file (#294, #295).

## 0.4.2 — 2026-11-22

### Added

- The voice of live sessions is now a setting: `:voice maple` (or `:set live_voice=…`, `[ui] live_voice`) picks one
  of omp's nine voices — `arbor`, `breeze`, `cove`, `ember`, `juniper`, `maple`, `sol` (the default), `spruce`,
  `vale` — for every window, from the next session on; on a phone it is two taps in the Commands sheet. Agents set
  `ui.liveVoice` with `settings.set`, or pass `voice` to `thread.live_connect`/`thread.live_start` (#240).
- A new thread can start in live voice: the draft thread's composer has the mic button too. Pressing it opens the
  microphone, creates the thread (with what you typed, if anything, as its first message) and starts talking to it in
  one tap; a thread started by voice is named after the first thing you say (#243).
- `Alt-j` / `Alt-k` (`:next-thread` / `:prev-thread`) select the next or previous thread of the left column from
  anywhere, also while typing in the composer, whose focus moves to the new thread's composer. They go on into the
  next or previous workspace and wrap around at the ends, skipping archived threads, collapsed workspaces and the
  threads the column's filter hides. Rebindable in `keymap.json` (#217).
- A wide window's left column collapses to nothing with *Hide threads* (the button at the end of its logo's row),
  `Space b` or `:threads.collapse`, so the view takes the whole window; *Show threads* at the start of the mode line,
  `Space b` again or `Space t` (which also focuses it) bring it back. Each window remembers it across reloads (#216).
- Agents can draw a widget right in the chat with the `omfp_card` tool: a terminal to show you something, a chart, a
  question with its own controls. The card lives in the conversation only (never in your views), collapses once the
  turn ends and comes back live when you open it. With `wait` the agent waits for your answer, given through the
  widget (`useAnswer()` in `omfp/sdk`) or the card's Cancel, optionally with a timeout; meanwhile the thread needs
  you, as with a question (#229).
- omfp can reuse standalone omp's logins: on a fresh install the welcome offers *Use my omp logins (…)*, and
  `:import-logins` copies them at any time. Only model-provider logins are copied, and only when you ask (or an agent
  or MCP client acting for you does); MCP credentials, settings and model configuration stay behind. omfp never runs
  omp on standalone omp's own login database: it makes a read-only copy of it in omfp's private data folder, lets omp's
  own `auth export` read that copy, deletes it right after, and imports the provider logins with `auth import`.
  The copy waits up to 2 s for a write standalone omp has in progress, is taken again when omp saved meanwhile, and
  creates nothing beside omp's database, so a read-only omp folder works too.
  The database is found with omp 18.22.0's directory rules from omfp's environment: omp's `.env` files are not read,
  and in the Flatpak a database under the host's `$XDG_DATA_HOME/omp` is not found. A browser (OAuth) login then lives
  in both apps, so a provider that rotates refresh tokens may sign one of them out later: log in there again. Copying
  is refused while a login runs (#199).

### Changed

- The threads a prompt job makes no longer fill their workspace's thread list in the left column: they are listed
  under their job in `Jobs (N)`, whose row gets an Open thread button next to Run that selects the job's thread (the
  latest run's for a job making a new thread per run). The job's row is the current one while its thread is selected,
  and shows when one of its threads needs you or failed, as do the collapsed `Jobs (N)` marks; `Space a`, the thread
  picker and the filter still find them, while `j`/`k` and `Alt-j`/`Alt-k` skip them. Archived ones stay under
  Archived, and threads of a job no longer declared stay in the list (#219).
- The terminal (`omfp:terminal` and the kit's `TerminalEmulator`) follows the app's theme instead of drawing white on
  black: its background, text, cursor, selection and 16 ANSI colors come from the theme, in both skins and color
  schemes and with user themes too, and switching theme or color scheme repaints open terminals without restarting
  them. Widgets can still set their own colors through `options.theme` (#214).
- A window keeps the 20 threads you last switched away from followed (was 5), so going back to one shows it at once,
  and a kept thread no longer keeps its omp process alive: once idle it stops after the idle timeout like a thread no
  window shows, its transcript stays in the window with the stopped state, and it starts again when you use it.
  `[ui] recent_threads` (0–100, or `"all"` to keep every thread opened in the window; `:set recent_threads=<n>`)
  sets how many threads a window keeps; each costs the window memory (about its snapshot, a few MB for a very long
  thread, so `"all"` can reach gigabytes after hundreds of long threads, too much for a phone). Clients keep a thread
  subscription without watching it with `subscribe { topic, watch: false }` and switch it with the new
  `watch { topic, watch }` (#226).
- Opening a thread no longer starts its omp: only sending something does (a message, a `/` command, a model or
  thinking change, Restart), so browsing threads with `Alt-j`/`Alt-k` costs no omp processes. A thread shown after
  the daemon restarted shows its conversation, read from its session file, in the stopped state; its `/` completion
  offers the commands its omp last announced, which the daemon now keeps with the thread, and is asked only once you
  type `/`. `thread.commands` never starts omp any more, and a window asks the usable models of stopped threads once
  per login instead of starting a short-lived omp for every thread it shows (#231).

### Fixed

- The daemon gives back the memory of threads you looked at: a thread whose omp is stopped and that no window shows
  or keeps leaves memory after the idle timeout (`idle_timeout_minutes`, 15 by default), and showing it again reads
  it from its session file. On Linux the `omfp` binary now allocates with jemalloc, which returns freed memory to the
  system; before, a daemon that had shown a few long threads stayed at a gigabyte or more until restarted (#260).
- Boring skin: the focused composer shows one accent ring around its rounded box instead of a misaligned second
  ring around the text area inside it (#215).
- Copy and paste work in the terminal (`omfp:terminal`): Ctrl+Shift+C copies the selection and Ctrl+Shift+V pastes,
  Cmd+C and Cmd+V on macOS, in the browser and in the desktop window. Plain Ctrl+C and Ctrl+V still reach the program
  (#213).
- A terminal (`omfp:terminal`, the kit's `TerminalEmulator`) closed or re-created right after it opened, e.g. by
  switching tabs quickly, no longer reports an uncaught `TypeError` (`this._renderer.value.dimensions`) from
  xterm.js among the window's errors (#225).
- The Linux desktop window zooms like a browser: Ctrl with `+` (or `=`), `-` and `0`, and Ctrl with the mouse wheel,
  which no longer scrolls. An image viewer keeps Ctrl with the wheel for its own zoom; Ctrl with the wheel over a row
  of view tabs zooms too, in browsers as well. Ctrl with the wheel over a conversation that follows its newest output
  keeps following it (#202).

### Release limitations

- macOS downloads are signed ad-hoc and are not notarized unless the release explicitly says otherwise. On first
  launch, allow the app in System Settings → Privacy & Security → Open Anyway. Updates may request microphone
  permission again.
- The Flatpak deliberately runs oh-my-pi, git and job commands on the host with your account's permissions; it is
  not an isolation boundary. Keep workspaces under your home directory. On NixOS, use the Nix package or configure
  a compatible `omp_bin`. Job processes left behind after their shell exits are not killed on the host.
- Standalone downloads do not cover Windows, Intel Macs or ARM Linux.
- Multi-select prompts of the `ask` tool do not show yet which choices are checked: oh-my-pi 18.22 sends that state,
  but omfp's prompt card does not use it yet.
- oh-my-pi always loads its own user `agent/mcp.json` from omfp's profile: omfp never writes it and neither lists nor
  calls its servers, but a thread's agent still sees a hand-written one.

## 0.4.1 — 2026-11-19

### Fixed

- A daemon started with `omfp daemon` from a terminal that was closed later no longer fails with `internal error:
  task … panicked with message "failed printing to stderr: Input/output error"` when a thread is opened (or on any
  later log line): what can no longer be printed is dropped. The tray and `omfp desktop` messages too (#209).

### Release limitations

- macOS downloads are signed ad-hoc and are not notarized unless the release explicitly says otherwise. On first
  launch, allow the app in System Settings → Privacy & Security → Open Anyway. Updates may request microphone
  permission again.
- The Flatpak deliberately runs oh-my-pi, git and job commands on the host with your account's permissions; it is
  not an isolation boundary. Keep workspaces under your home directory. On NixOS, use the Nix package or configure
  a compatible `omp_bin`. Job processes left behind after their shell exits are not killed on the host.
- Standalone downloads do not cover Windows, Intel Macs or ARM Linux.
- Multi-select prompts of the `ask` tool do not show yet which choices are checked: oh-my-pi 18.22 sends that state,
  but omfp's prompt card does not use it yet.
- oh-my-pi always loads its own user `agent/mcp.json` from omfp's profile: omfp never writes it and neither lists nor
  calls its servers, but a thread's agent still sees a hand-written one.

## 0.4.0 — 2026-11-19

### Added

- Widgets can call the tools of the workspace's MCP servers, with no thread running: `useMcp(server)` lists a
  server's tools and calls them, `useMcpTool(server, tool, args)` calls one tool like `useCall`, and `mcpText(result)`
  reads its text; agents and scripts reach the same with the protocol methods `mcp.tools` and `mcp.call`. The daemon
  talks to `http` and `sse` servers itself with the OAuth login made with `/mcp reauth <name>` and renews it the way
  oh-my-pi does, so threads and widgets share one login. `stdio` servers cannot be called this way yet (#205).
- Mermaid diagrams: a `mermaid` code block in a reply, a subagent's output, a widget or a Markdown file preview is
  drawn in the theme's colors and fonts, with a Source toggle to see its text; an invalid diagram stays code with
  Mermaid's error below it (#200).

### Changed

- MCP servers belong to the workspace: `omfp:mcp` and `workspaces.mcp_servers` list only the workspace's own config
  files (`.omp/mcp.json`, `.claude/`, `.cursor/mcp.json`, `.vscode/mcp.json`, a root `mcp.json`), no longer omfp's
  profile `agent/mcp.json` nor Claude Code's or Cursor's configs under `~`, and `/mcp` commands that would write a
  user-level config (`--scope user`, `/mcp enable|disable` of a server not in the workspace's `.omp/mcp.json`) are
  refused. `McpServers` no longer carries `userConfig`, nor a server's source its `scope` (#205).

  **Migration:** move servers from `<data-dir>/omp-profile/agent/mcp.json` into each workspace's `.omp/mcp.json`;
  existing logins keep working.
- The card of an LSP `rename` shows the old and new symbol name, the total (`6 edits in 3 files`) and each file's
  edit count; a preview's files open as they are (the renamed file at the call's line) rather than against `HEAD`, and
  a list of more than 8 files collapses behind a "… N more files" button (#193).
- When the which-key panel (`Space`, `g`, …) has more keys than fit a short window, only its keys scroll, between its
  title and the `esc` row, and the edge with more keys past it fades out, so the keys below the fold no longer go
  unnoticed where scrollbars are hidden (#192).

### Fixed

- `omfp:jobs` no longer shows "never ran" next to the running state while a job's first run is in progress (#194)
- A small image attached to a message is no longer stretched across the transcript's column: images show at most at
  their natural size, scaled down only to fit (#191).
- The chat's images can be zoomed: an image attached to a message now opens at full size on a click, and that full
  view (also of a tool's images and of `omfp:browser`'s screenshots) zooms and pans like an image file: the zoom
  buttons, `100%`, Fit, Ctrl with the wheel, two fingers on a touch screen, dragging.

### Release limitations

- macOS downloads are signed ad-hoc and are not notarized unless the release explicitly says otherwise. On first
  launch, allow the app in System Settings → Privacy & Security → Open Anyway. Updates may request microphone
  permission again.
- The Flatpak deliberately runs oh-my-pi, git and job commands on the host with your account's permissions; it is
  not an isolation boundary. Keep workspaces under your home directory. On NixOS, use the Nix package or configure
  a compatible `omp_bin`. Job processes left behind after their shell exits are not killed on the host.
- Standalone downloads do not cover Windows, Intel Macs or ARM Linux.
- Multi-select prompts of the `ask` tool do not show yet which choices are checked: oh-my-pi 18.22 sends that state,
  but omfp's prompt card does not use it yet.
- oh-my-pi always loads its own user `agent/mcp.json` from omfp's profile: omfp never writes it and neither lists nor
  calls its servers, but a thread's agent still sees a hand-written one.

## 0.3.1 — 2026-11-18

### Fixed

- Selecting a thread low in a long list of workspaces no longer scrolls the whole window up, leaving an empty band at
  the bottom: only the left column scrolls (#167).
- The header's context meter refreshes when a turn ends and after every compaction, manual or automatic, instead of
  only when the thread is selected again (#168).
- `:compact <mode>` (and `/compact soft`, …) on a thread that is already compacted shows one
  `Compaction skipped: <reason>` row instead of a second `Compaction failed: <reason>` one, and its toast, which only
  says the compaction started, no longer carries a success mark (#169).
- With `skin = boring`, the key hint in buttons (`enter` in Send) is readable again: it takes the button's own text
  color instead of a muted gray that nearly vanished on the dark Send button, also with `theme = matugen` (#170).
- A file of the workspace reached by its absolute path (a breakpoint in `omfp:debug`) and by its workspace-relative
  path (a tool card) now opens in one tab, which moves to the line of the latest opening, instead of two tabs. Tabs
  kept from before show once too (#171).
- `omfp:browser` no longer presents a tab's address as current after the agent clicked, went back or ran code in
  the page: oh-my-pi reports an address only when a tab is opened or sent somewhere with `goto`, so the box now says
  "It may have left this address since" with the call that may have moved it, until a later call reports one (#172).
- An agent's `omfp_thread_wait` without `promptId` no longer answers at once with the thread's previous prompt when
  the agent's `thread.prompt` for that thread is still being sent (two tool calls in the same turn): it waits for the
  new prompt instead. Its description now also says to call it once `thread.prompt` answered (#173).
- A window no longer flashes the default Synth palette and Crush skin for a moment while it loads: the daemon serves
  the page with the configured `[ui]` theme, skin, density, motion and font size already applied (#174).

### Release limitations

- macOS downloads are signed ad-hoc and are not notarized unless the release explicitly says otherwise. On first
  launch, allow the app in System Settings → Privacy & Security → Open Anyway. Updates may request microphone
  permission again.
- The Flatpak deliberately runs oh-my-pi, git and job commands on the host with your account's permissions; it is
  not an isolation boundary. Keep workspaces under your home directory. On NixOS, use the Nix package or configure
  a compatible `omp_bin`. Job processes left behind after their shell exits are not killed on the host.
- Standalone downloads do not cover Windows, Intel Macs or ARM Linux.
- Multi-select prompts of the `ask` tool do not show yet which choices are checked: oh-my-pi 18.22 sends that state,
  but omfp's prompt card does not use it yet.

## 0.3.0 — 2026-11-17

### Added

- omp's `/` commands that only work in its terminal UI no longer go to the model as plain text: `/login`, `/logout`,
  `/model` (the header's model list, also `:model`), `/compact`, `/fork`, `/copy`, `/export`, `/new`, `/hotkeys` and
  `/resume` run omfp's own equivalent, and the others (`/settings`, `/quit`, `/tree`, …) are listed greyed out in the
  `/` suggestions with the reason and not sent. When omp refuses a command it runs, an error now says why.
- The built-in **`omfp:debug`** widget (`:widget add omfp:debug`) shows the selected thread's debug session when the
  agent runs a program under a debugger: its status, where it stopped, the stack and variables the agent last read
  there, and the breakpoints; each place opens the file at its line. It only shows: oh-my-pi lets the agent, not the
  UI, drive the debugger.
- `:copy` copies the selected thread's conversation to the clipboard as Markdown (with a message focused in the
  transcript, only that message), and `:export` saves it as a `.md` file named after the thread: the browser
  downloads it, the desktop window saves it in the Downloads folder. Messages go under their author, tool calls are
  one line with their result, thinking is left out and images are placeholders. Both are also in the header's `⋯`.
- OAuth sign-ins started by `/mcp reauth <name>` or by logging in to a provider can be finished from a browser on
  another machine: when the provider sends the browser back to `localhost` and the page fails to load, paste its
  address into the new **Paste the address your browser ended on** field under the URL's chat card or toast, and the
  daemon hands it to oh-my-pi on its own host (`oauth.callback`, also open to agents). Only the exact callback
  oh-my-pi is waiting on is accepted.
- An opt-in **boring** skin, a calm and modern alternative to the default Crush look (in the manner of Linear,
  Notion and claude.ai): `:set skin=boring` (or `skin = "boring"` under `[ui]` in the config file) switches every
  window to the system sans-serif (monospace only for code), neutral gray chrome with the theme's accent kept for
  focus, links and progress, light borders, the user's messages in a gray bubble and replies as plain text, plain
  chevrons, a simple spinner and no decorative animation. It works with every theme; `:set skin=crush` goes back.
  The `/kit` gallery has a skin picker next to the themes.
- `:compact [focus]` compacts the selected thread's context on demand, like oh-my-pi's `/compact`: oh-my-pi
  summarizes the conversation so far, with the words after `:compact` as what the summary should focus on, and the
  transcript shows the compaction as a notice; a toast says how big the context was. It is refused while the thread
  works. `:compact soft|remote|snapcompact [focus]` picks oh-my-pi's method for that once, and `/compact` in the
  composer runs `:compact`. The header's `⋯` offers it too, with a field for the focus.
- Readable cards for oh-my-pi's code-intelligence tools. Calls of the tools oh-my-pi offers as `xd://` devices
  (language servers, `ast_grep`, `ast_edit`, MCP tools) show as cards of those tools instead of a `write` to an
  `xd://` path. `lsp` diagnostics list each problem with its severity and a `path:line` that opens the file there;
  definitions and references list their locations with the source; symbols open at their lines; renames and code
  actions list the files they changed, which open against `HEAD`; hover shows its documentation. `ast_grep` shows each
  match's code, highlighted, with a link to its line; an `ast_edit` preview shows its diff per file. Language servers
  come from the daemon's environment: a card says so when oh-my-pi finds none for a file.
- A **Browser** widget (`:widget add omfp:browser`) lists the tabs the agent drove with oh-my-pi's browser in the
  selected thread: each tab's name, the address it last opened, its last action and the latest screenshot it took,
  which opens at full size. It shows what the agent's browser calls reported, not the live page: oh-my-pi offers no
  live view or way to take over its browser to a client.
- Four calm built-in themes that suit the boring skin (and work with Crush too): `graphite` (cool neutral grays, a
  restrained indigo accent, inspired by Linear), `paper` (warm off-white or warm charcoal, a muted blue accent,
  inspired by Notion), `clay` (ivory or warm dark, a terracotta accent, inspired by claude.ai) and `primer` (GitHub's
  Primer light and dark). Choose one with `:theme graphite`, `:set theme=paper` or `theme = "clay"` under `[ui]`; the
  `/kit` picker shows them all.

### Changed

- The user theme (the matugen template's `~/.config/omfp/theme.css`, `omfp theme set` or `theme.set`) now has its own
  theme name, `matugen`, and the windows show it only while that theme is selected (`:theme matugen`, `:set
  theme=matugen`, `theme = "matugen"` under `[ui]`; the `/kit` picker shows it with the matugen fixture). With any
  other theme the built-in palette shows and the daemon keeps the user theme, still updated live, for when `matugen`
  is selected again; `matugen` without a user theme is Synth. **Migration**: if you use a matugen or hand-written
  theme, select `matugen` once (`:theme matugen`) to see it again. The `/kit` gallery's `?theme=matugen-forest` is
  now `?theme=matugen`.
- The left column's workspace sections are tidier: the thread count sits at the right end of the header, with the
  menu and delete buttons appearing in its place on hover; `+ thread` follows the threads; then two collapsed rows,
  `Jobs (N)` and `Archived (N)`, each toggled on its own. `Jobs (N)` replaces the job counts after the workspace
  name: it marks running and failing jobs and an invalid `jobs.json` at its right end, and expanded lists the jobs
  with their state or next time, a press opening that job in `omfp:jobs`, with Run or Stop on hover.
- The default view has the MCP servers (`omfp:mcp`) as a side tab after Background. Workspaces that already have a
  `.omfp/views.json` keep it: `:widget add omfp:mcp` adds the tab there.
- Consecutive file reads show as one `read N files` card instead of a card per file, also when the agent reads one
  file per reply, as long as nothing else shows between the reads: it spins while any read runs and is marked failed
  when one failed, which stays visible while the group is collapsed; open, it lists each read with its path (and line
  range), which opens the file, and each read opens to its output.
- omfp now runs oh-my-pi 18.22.0 (was 18.18.6); install that version when you bring your own `omp`.

### Removed

- Todo lists no longer show a `blocked` status with its blocker: oh-my-pi 18.19 removed blocked tasks, and a blocked
  task of an older session shows as pending.

### Fixed

- Opening or reloading a window no longer flashes the user theme (`theme.css`) when the chosen theme is not
  `matugen`: the daemon now serves `/theme.css` empty under any other theme (#154).
- A manual compaction oh-my-pi skips (`Nothing to compact (session too small)`, `Already compacted`) shows as
  `Compaction skipped: <reason>` instead of a failed compaction, and a manual compaction over the protocol
  (`thread.compact`) waits up to 10 minutes for oh-my-pi's summary instead of failing after 30 seconds.

### Release limitations

- macOS downloads are signed ad-hoc and are not notarized unless the release explicitly says otherwise. On first
  launch, allow the app in System Settings → Privacy & Security → Open Anyway. Updates may request microphone
  permission again.
- The Flatpak deliberately runs oh-my-pi, git and job commands on the host with your account's permissions; it is
  not an isolation boundary. Keep workspaces under your home directory. On NixOS, use the Nix package or configure
  a compatible `omp_bin`. Job processes left behind after their shell exits are not killed on the host.
- Standalone downloads do not cover Windows, Intel Macs or ARM Linux.
- Multi-select prompts of the `ask` tool do not show yet which choices are checked: oh-my-pi 18.22 sends that state,
  but omfp's prompt card does not use it yet.

## 0.2.1 — 2026-11-17

### Fixed

- Deleting a thread while its oh-my-pi process is starting (for example right after opening it) no longer leaves
  that process running for the deleted thread or its data directory behind.

## 0.2.0 — 2026-11-17

### Added

- Declared workspace jobs: a workspace's `.omfp/jobs.json` defines shell commands or prompts to a new or reused
  thread, run by hand, on a cron schedule or kept running as services. Job counts show next to the workspace name,
  `omfp:jobs` lists jobs with their run history and output, and archiving or deleting a thread whose agent started
  background runs asks whether to keep them running.
- Reusable daemon-owned PTY sessions for interactive CLI programs, with a `useTerminal` widget hook, a configurable
  xterm.js `TerminalEmulator` kit component and the copyable `omfp:terminal` built-in, which starts the daemon's
  `$SHELL` by default, another shell through its `shell` prop, or any `command`. Agents can read a terminal's visible
  screen through `terminals.screen`.
- The composer shows the current activity (thinking, a running tool or work) with its elapsed time and Abort; while
  the model reasons it previews the latest line of its reasoning instead of a generic "Thinking…".
- Type `@` in the composer to complete workspace files with fuzzy search; the chosen file is inserted as an
  `@path` mention, as in oh-my-pi's terminal UI.
- Readline/Emacs line-editing keys in the composer's insert mode (`Ctrl-a`, `Ctrl-e`, `Ctrl-b`, `Ctrl-f`, `Ctrl-k`,
  `Ctrl-u`, `Ctrl-w`, `Ctrl-y`, `Ctrl-t`, `Ctrl-p`/`Ctrl-n` and more), each a rebindable command. `Ctrl-a` moves to
  the start of the line; select all is `Ctrl-Shift-a`. Chords the browser reserves (`Ctrl-w`, `Ctrl-n`, `Ctrl-t`)
  work only where the browser lets them through.
- The transcript shows a day separator (`Yesterday`, `Thu 12 Nov`) where the day changes between messages, so older
  conversations show when they were written; conversations of today are unchanged.
- The draft thread's composer accepts pasted and dropped images, and its first message may be images only.

### Changed

- A non-archived thread row's `×` now archives it immediately, without confirmation. An archived row's `×` and
  explicit Delete controls still remove the conversation immediately; the workspace is kept.
- Middle-click a thread in the left list to delete it without selecting it first or starting browser autoscroll.
  Archiving or deleting the selected thread clears the selection and its draft.
- Conversation search highlights every occurrence of the query in the visible messages, the current one distinct.
  Enter and Shift-Enter visit each occurrence, expanding thinking blocks that contain one; Escape clears them.
- Switching threads restores the destination thread's view and the tab it last selected in each tab group,
  including chat, file and widget tabs. Open file and widget tabs stay shared by the workspace; a remembered tab that
  was closed falls back to the group's first tab.
- The daemon runs up to 64 oh-my-pi processes at once by default, instead of 8.

### Fixed

- Threads whose saved model can no longer be restored (for example, after moving to omfp's own profile without
  logging in to that provider) open with their conversation readable instead of only failing. The header says the
  saved model is unavailable and offers the usable models and Log in; picking one resumes the same conversation with
  it. omfp never switches the model or provider on its own.
- Agent shell tools see the host's own CLI configuration again (for example `gh` logins under `XDG_CONFIG_HOME`);
  only oh-my-pi's own configuration stays in omfp's profile.
- Adding or removing a repository in a workspace no longer posts the daemon's `Added …` / `Workspace directories:`
  output into every running thread of that workspace, nor counts as thread activity. Directory commands you type
  yourself still show their output.
- The provider login picker no longer overlaps long provider names, ids and login status. Each row shows the name
  on its own line with the id and status under it, wraps long text and grows to fit, so its highlight covers it.
- `omfp:terminal` without props starts a shell again instead of failing on a literal `${SHELL:-sh}`.
- On macOS, closing the window right after closing a file tab no longer brings the tab back on the next launch: the
  window waits for WebKit to save its last local storage writes before quitting.
- A folder or URL typed into the Workspace panel's add-repository field while the previous add is still finishing
  is no longer wiped when that add completes; the field clears only if it still holds what was added.
- Model-discovery schemas now expose `models` and each entry's `provider`, `id` and `name`, with discoverable
  create/set-model selector examples and matching generated TypeScript types.
- A failed first prompt that leaves a daemon thread now selects that thread and restores its unsent composer draft,
  including images and paste chips. Retry reuses the same conversation instead of creating a duplicate.
- Explicit `:open` arguments now accept bare media filenames, unknown extensions and spaces. They reach normal
  workspace lookup, disambiguation and missing-file feedback without loosening inline prose path recognition.
- Empty workspace/init keymap updates no longer cancel a pending leader chord during thread previews. Actual
  changed mappings still apply with normal sequence-reset behavior.

### Release limitations

- macOS downloads are signed ad-hoc and are not notarized unless the release explicitly says otherwise. On first
  launch, allow the app in System Settings → Privacy & Security → Open Anyway. Updates may request microphone
  permission again.
- The Flatpak deliberately runs oh-my-pi, git and job commands on the host with your account's permissions; it is
  not an isolation boundary. Keep workspaces under your home directory. On NixOS, use the Nix package or configure
  a compatible `omp_bin`. Job processes left behind after their shell exits are not killed on the host.
- Standalone downloads do not cover Windows, Intel Macs or ARM Linux.
- The pinned oh-my-pi's RPC prompts do not expose checkbox selection state; multi-select prompts cannot yet show
  which choices are checked.

## 0.1.0 — 2026-11-15

### Added

- Browser and desktop clients for oh-my-pi, with independent agent threads that keep working when windows close.
  Multiple windows and devices share one daemon.
- Workspaces containing repositories, symlinks and git worktrees; reorder workspaces and threads with drag-and-drop
  or keyboard controls, and fork a conversation into a new thread from a message.
- Streaming conversations with thinking blocks, tool cards and images from tool results; steer a running agent,
  queue follow-ups, answer approvals and prompts, and see session and subagent costs separately.
- Provider login from the app, a first-run welcome screen and live voice conversations through oh-my-pi.
- Customizable React widgets, live-reloaded layouts and init files, a reusable widget library, background jobs and
  subagent controls. Agents can drive the interface through the daemon protocol or its MCP server.
- File editing with vim keys and git diffs; PDF, image, audio, video, Markdown, CSV, JSON and YAML viewers.
  Images support zoom, pan and comparison with HEAD. Absolute paths outside the workspace open read-only.
- A keyboard-driven command line, configurable bindings, phone layouts, notifications and message history.
- Light and dark themes, including Catppuccin, Gruvbox, Tokyo Night, Nord, Solarized and Rosé Pine, custom CSS themes
  and a macOS system-accent theme.
- Nix packages and standalone downloads bundling the pinned oh-my-pi: a headless Linux x86_64 tarball
  (glibc 2.34+), a Linux x86_64 desktop Flatpak, and macOS Apple silicon DMG and ZIP packages (macOS 14+).
- A project website built from the same Crush component kit as the app, published independently through GitHub Pages.

### Changed

- Thread Delete controls now remove the conversation immediately, without confirmation. The workspace is kept;
  Archive remains the non-destructive alternative.
- Middle-click a thread in the left list to delete it without selecting it first or starting browser autoscroll.
  Deleting the selected thread clears the selection and its draft, as before.
- `threads.create` requires an explicit `workspace`: use `{ "id": "…" }` for an existing workspace or
  `{ "new": {} }` to create one. Clients that omitted it must add one of these choices.
- Automatically generated thread titles now follow sustained conversation changes, using bounded recent context
  with project continuity. Updates are conversation-driven and rate-limited; brief digressions, cosmetic variants
  and generation failures keep the previous title. Explicit user/API/agent titles are never overwritten.
- omfp now uses its own omp profile at `<data-dir>/omp-profile` (normally
  `~/.local/share/omfp/omp-profile` on Linux, `~/Library/Application Support/omfp/omp-profile` on macOS).
  Credentials, user settings, models, agents and MCP configuration no longer use standalone `~/.omp/agent`.
  Existing users must log in again with `:login` and configure the new `agent/` directory explicitly: nothing is
  imported or copied automatically and there is no sharing mode. Existing threads, history and project config stay.
- Informational MCP mount/unmount notices are hidden in transcripts by default. Use `:set show_xdev_notices=true`
  to reveal retained notices live, or `false` to hide them again; events, warnings/errors, startup inventory records
  and MCP tools remain unchanged.
- Keep the detached sidebar's logo, workspace field and thread filter visible while its thread list scrolls on
  phones and narrow windows.
- `/` searches the current conversation; `Space /` opens a fuzzy thread picker with live previews. Enter confirms,
  Escape restores the original thread. `Space t` focuses threads in wide windows and toggles the narrow drawer.
- `Space v` is the fuzzy view picker, with visible `1`–`9` shortcuts and arrows/Enter. Use `[ v` / `] v` to cycle;
  the old `g v` and `Space v v/n/p` paths are removed. Notices open by click or `:notice`, not `g n`.
- Cleared composer drafts show an `Esc` then `u` recovery hint. Normal-mode `u` restores only the latest draft
  this thread's `Ctrl-C` cleared, including images and paste chips; it is not general undo.
- `Space f` opens a fuzzy file picker across all workspace repositories and the workspace folder, showing each
  file's repository and containing folder. Filtering happens before the result limit, so later repositories remain
  searchable. `g f` and `Space f o` are removed; use `:open` for an explicit or focused path.

### Fixed

- Linux Tauri development builds and the Nix desktop package now include the GStreamer demuxers and codecs needed
  for common video, including H.264, instead of leaving unsupported media capable of stalling its WebKit window.
- Select a model before the first message, including in a draft that has not created a daemon thread yet. The first
  prompt uses that model, and failed creation keeps the choice for retry. Existing threads cannot send while a model
  change is still being applied.

### Release limitations

- macOS downloads are signed ad-hoc and are not notarized unless the release explicitly says otherwise. On first
  launch, allow the app in System Settings → Privacy & Security → Open Anyway. Updates may request microphone
  permission again.
- The Flatpak deliberately runs oh-my-pi, git and job commands on the host with your account's permissions; it is
  not an isolation boundary. Keep workspaces under your home directory. On NixOS, use the Nix package or configure
  a compatible `omp_bin`. Job processes left behind after their shell exits are not killed on the host.
- Standalone downloads do not cover Windows, Intel Macs or ARM Linux.
- The pinned oh-my-pi's RPC prompts do not expose checkbox selection state; multi-select prompts cannot yet show
  which choices are checked.
