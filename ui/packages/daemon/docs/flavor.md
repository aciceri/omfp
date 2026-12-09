# The default flavor (`@omfp/flavor`)

omfp's core is small: the chat (`omfp:header` over `omfp:chat`), opened files (`omfp:file`), the `:` line and a few
keys (`:`, `?`, `i`, `Esc`, `Ctrl-c`). Everything opinionated is the **default flavor**, one plugin the user's init file
loads; the starter `~/.config/omfp/init.ts` the daemon writes on its first run does:

```ts
import browser from "@omfp/browser";
import flavor from "@omfp/flavor";

export default (ctx) => {
  ctx.plugin(flavor);
  ctx.plugin(browser);
};
```

Without it the window is the core alone and says so ("No flavor loaded"). Loaded from the user's init file, its
layout, keys and look reach every window daemon-wide; its widgets, URI schemes and file readers reach every workspace.

## Parts and options

Each part is an option: `false` leaves it out, an object configures it, absent or `true` loads it with its defaults.

```ts
ctx.plugin(flavor, {
  web: { private: false, timeoutMs: 10_000 },
  github: { remotes: ["origin"], hosts: ["github.com", "ghe.example.com"] },
  readers: { pdf: false, sqlite: { rows: 50, timeoutMs: 5_000 } },
  widgets: { exclude: ["terminal"] },
  layout: { slots: { phoneBar: false } },
  keys: false,
});
```

| Part | What it declares | Options |
| --- | --- | --- |
| `longTasks` | Agents announce long tasks with a rough estimate, report their jobs' progress without being asked, revise the estimate as needed and notify when done. This guidance is contributed alongside custom agent context. | |
| `layout` | The default view (header over the `main` tabs with the chat, the `side` tabs with `omfp:canvas`) and the shell's slots: the threads column (`left: "omfp:threads"`), the mode line's view tabs (`modeLine: "omfp:views"`), the phone's area bar (`phoneBar: "omfp:areas"`), the chat's dial of your messages (`transcriptRail: "omfp:rail"`). | `view` (a layout, `false`: none), `title`, `slots` (per slot a reference or `false`) |
| `keys` | Vim-style moves (`j`/`k`, `g g`, `Ctrl-d`…), the `Space` leader and its groups, `] v`/`[ v`, `Alt-…` chords, readline keys in the composer: the "Flavor bindings" of omfp://keymap. | |
| `settings` | omfp's own look: `ui.skin: "crush"`, `ui.theme: "synth"` (the core's are `boring` and `graphite`); `threads.autoResume: true`: interrupted turns resume by themselves (the core's is `false`, omfp://docs/settings); `threads.prewarm: 1`: one spare thread worker kept loaded (the core's is off). | |
| `fileViewers` | Read-only previews in opened text files: Markdown, CSV/TSV tables and JSON/JSONC/YAML trees. With `false` these files open as source, with editing and diffs unchanged. | |
| `widgets` | The ready widgets as `omfp:<name>` (omfp://docs/builtins): activity, background, canvas, changes, debug, jobs, mcp, rail, terminal, todos, tree, web, workspace. | `exclude` (names) |
| `web` | `https://` and `http://` for agents' `read`: a page as Markdown (omfp://docs/uris). | `private`, `timeoutMs`, `maxBytes`, `maxRedirects`, `cacheSize`, `cacheTtlMs`, `userAgent`, `readability` |
| `git` | A Git provider for file search, base diffs against HEAD, and path completion, plus the `git.roots` workspace method for `omfp:changes`. | |
| `github` | `pr://` and `issue://` for agents' `read`, through the user's `gh`. | `gh`, `git`, `remotes`, `hosts`, `timeoutMs`, `listLimit` |
| `readers` | File readers for agents' `read` (omfp://docs/readers), each `false` or its options: `archive` (zip, tar, tar.gz, tar.zst), `sqlite` (read-only), `json` (JSON and JSON Lines through `jq`), `pdf` (text by page), `notebook` (`.ipynb`). | `archive`: `zip`, `tar` (extensions), `maxMemberBytes` (8 MiB), `timeoutMs` (30 s); `sqlite`: `extensions`, `rows` (100), `maxCellChars` (500), `timeoutMs` (10 s); `json`: `jq` (command), `json`, `jsonl` (extensions), `maxOutputBytes` (4 MiB), `timeoutMs` (30 s); `pdf`: `extensions`, `maxBytes` (64 MiB), `maxPages` (100), `timeoutMs` (60 s); `notebook`: `extensions`, `maxBytes` (32 MiB), `maxOutputChars` (2000) |
| `activity` | The log of what agents did through omfp (`omfp:activity`), as the workspace method `activity.list` (`workspace.call`). | `keep` (entries kept, 10000) |
| `predict` | The composer's word completion from the user's sent prompts, as the workspace methods `prompts.predict_word` and `prompts.predict_word_feedback`. | `learnChars` (characters learned per request, 64000) |
| `live` | Live voice: the composer's mic, the live panel, `:live`, `:mute` and `:voice <voice>`; a call with Codex realtime (your `openai-codex` login) that hands what you ask to the thread's agent. It runs daemon-wide in the user's own host and ends with its window, its thread or the daemon. | `voice` (the calls' voice, `sol`), `endpoint` (`{ baseUrl, apiKey? }`: an OpenAI Realtime compatible server instead of Codex; default from `OMFP_LIVE_ENDPOINT`, `OMFP_LIVE_API_KEY`) |

Your own declarations after `ctx.plugin(flavor)` win: `ctx.settings({ ui: { theme: "nord" } })`, `ctx.keys.bind(…)` of
the same keys, `ctx.views.define("default", …)`, `ctx.shell.slot("left", "./widgets/my-column")`. A workspace's init
file wins over the user's for its views, slots and widgets. The widgets the user's init file declares also reach
windows without a workspace (the `index` topic's `widgets`): the default view's `omfp:canvas` shows before a thread
is chosen. So does a slot it fills with a module path (`ctx.shell.slot("left", "./my-column.tsx")`), as the user's
widget `shell.left`.

Each part is also a plugin of its own, for a fork that picks some: `layoutPlugin`, `keysPlugin`, `settingsPlugin`,
`widgetsPlugin`, `fileViewersPlugin`, `webPlugin`, `gitPlugin`, `githubPlugin`, `readersPlugin`, `activityPlugin`, `predictPlugin`, `livePlugin` and
`longTasksPlugin` (`ctx.plugin(webPlugin, { private: false })`). `web`, `github`, `readers`, `activity`, `predict` and
`longTasks` load in workspace hosts only (`inject: ["omfp"]`), `live` in the user's own host only (`inject: ["auth"]`); `activity` and
`predict` keep their data in their `ctx.dataDir` (`<data>/workspaces/<id>/plugins/flavor-activity|flavor-predict/`). The exports `BINDINGS`,
`DEFAULT_LAYOUT`, `SLOTS`, `UI` and `WIDGETS` are the parts' data.

The `layout` part provides the `omfp:views` and `omfp:areas` widget modules for their active slots, independently
of `widgets`. A slot set to `false` draws nothing. An init that uses one of these references without the flavor
can load `layoutPlugin` or declare its own widget under that name. The core still provides the threads column.

While your live call is running, the mic button, `:live`, and `:mute` mute or unmute the microphone without closing
the call. Use **End** or Escape with the live panel focused to hang up.

## Experimental Claude live voice

In the **user** init, pass the `claude` options to the flavor to use Claude Dictate and Read Aloud instead of Codex
Realtime. This is a local spike against undocumented endpoints; the normal live backend stays the default.

```ts
ctx.plugin(flavor, {
  live: {
    claude: {
      binary: "/path/to/google-chrome",
      orgId: "<Claude organization UUID>",
    },
  },
});
```

Run `:claude-login` and sign in normally in the separate Chrome window. Once signed in, start voice from the
usual mic button. Chrome opens only for login; Dictate and Read Aloud connect directly from the daemon. The login
helper imports only the Claude session cookies for these endpoints, never challenge cookies or model-provider
credentials. Durable cookies are cached in a private local file in the flavor's data directory; session-only cookies
are kept in memory. If the cache expires, run `:claude-login` again. A rejected or challenged connection is reported
as an error, not retried through Chrome. Each Dictate stream generates a new conversation UUID without making a
separate conversation creation request. Dictate can signal a possible segment end, but a quiet-audio fallback can
close the stream without that hint once text has appeared.
It defaults to 1,000 ms of quiet audio; `live.claude.silenceMs` can override it within 400–2,000 ms. Shorter waits can
split speech at natural pauses. `:live-finish` ends the current dictation without ending the session. Read Aloud
receives short spoken replies, not the complete written agent response. This spike uses Italian recognition and synthesis.

### Claude voice routing

Claude voice always uses the fast router. It creates a disposable pi thread with no tools for each
routing request, using the selected thread's model and omfp login. No separate text provider key is needed, and
an unavailable model fails instead of sending dictation to a different provider. The
helper receives final dictation and context from the thread's voice conversation, not partial audio or the main
thread's written history. Reopening the microphone in the same thread restores the finalized voice transcript
and recent context without replaying it. Stopping or archiving the thread keeps that history; a deletion observed
while Claude voice is loaded removes it. A delegation sends the current request and its recent voice context in
one prompt, with the past conversation marked as reference data. The call can prepare one unused helper in advance;
each helper still receives at most one prompt and is removed after use. Direct
answers can start speaking sentence by sentence on one Read Aloud stream, without starting a turn in the main thread.
The router can open that stream while it is thinking; it sends no text until a reply is ready to speak.

The router composes brief acknowledgements in the listener's language. The main thread keeps its normal tools and
approvals. For a request delegated during the call the complete reply stays written, and the router can give a brief
spoken summary when an outcome is available.
New input takes priority over that summary. Microphone sound without recognized words can delay the summary until
quiet returns, rather than discarding it. The router also remembers the outcome for follow-up questions. Ask where
things stand while work is running, or give a correction to steer that work. If the thread is already idle
when the correction arrives, it is rejected instead of starting a new turn. Talking during playback cuts the spoken
reply without stopping already admitted work. The window can carry a short buffered prefix into the next dictation so
the first syllables are not lost. Detection relies on browser echo cancellation; real-device behavior varies. The
window can interrupt on a brief, clear voiced onset, but still requires several independent voiced frames rather
than an isolated loud peak. Other voices and music can still trigger it. For diagnosis, set
`globalThis.__omfpClaudeVoiceDiagnostics = true` in the window’s developer console. It logs only interruption
stages, not microphone audio or transcripts. To check a microphone and speaker combination, try a single clap
and a short word separately during playback. Check that the clap leaves playback running, the word cuts it promptly,
its beginning appears in dictation, and any already delegated work keeps running.

The Claude voice panel opens maximized within the chat pane and hides the text composer without
clearing its draft. The scrollable voice transcript distinguishes user and assistant turns and puts the spectrum
below the text. The played portion is estimated from browser audio timing and freezes if interrupted. Use the split
toggle to see the written thread. The panel distinguishes an active lookup from work delegated to the thread.
The owner window plays quiet local cues when dictation becomes ready and when a lookup starts or a request is accepted.

For current public facts, the voice router prefers a quick hosted web search using an available Anthropic login.
A short grounded answer from that provider is spoken without invoking the router model again. The main thread's
search behavior is unchanged. The voice router can try a better query or hand off a deeper investigation on a follow-up.

For a single direct lookup that returns snippets instead of asking another model to search, import
`braveVoiceSearch` from `@omfp/flavor` and set `router: { search: braveVoiceSearch(() => process.env.BRAVE_SEARCH_API_KEY ?? "") }`.
This requires a Brave Search API key in the daemon's environment. A custom `search(query, signal): Promise<string>`
also works. The router treats its result as untrusted data and may answer from it, but not delegate based on it.

## Changing a flavor widget

`:widget copy omfp:<name> [<new name>]` (`widgets.copy`) copies the widget's folder into
`<workspace>/.omfp/widgets/<name>/` (or `<new name>/` if given). The copy is live until the next init reload.
To keep it, declare its entry point relative to `.omfp/init.ts`, for example
`ctx.widgets.define("todos", "./widgets/todos/index.ts")`. Using the same name replaces the flavor's widget
in that workspace. The flavor's widgets are written like any agent widget (omfp://docs/widgets), so the copy runs as is.
