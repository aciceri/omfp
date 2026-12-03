# Settings

Settings are declared in code, in init files (omfp://docs/init); changes from the window last only until the daemon
restarts or the next `:reload-init`.

```ts
ctx.settings({
  ui: { theme: "nord", skin: "boring", density: "compact" },   // the user's init file only
  daemon: { deleteArchivedAfter: "30d" },                       // the user's init file only
  agents: { maxDepth: 3, codemode: false },                     // per workspace
});
```

Declarations merge in order (the user's file first, later values win, `null` restores the default). A wrong key or
value fails the file.

| Key | Values |
| --- | --- |
| `ui.theme` | `synth` (default), `catppuccin`, `gruvbox`, `tokyo-night`, `nord`, `solarized`, `rose-pine`; calm ones for the boring skin: `graphite`, `paper`, `clay`, `primer`; `accent` (the macOS system accent); `matugen` (the user's `theme.css`). |
| `ui.skin` | `crush` (default: monospace chrome, box-drawing glyphs, motion) or `boring` (system sans-serif, neutral gray). Kit components follow it; a widget's own styles do not. |
| `ui.density`, `ui.fontSize`, `ui.fonts` | `compact`/`normal`; 10–28 px; `{ prose?, ui?, code? }` font families. |
| `ui.motion`, `ui.notifications` | `full`/`reduced`/`none`; `always`/`never`/`background`. |
| `ui.recentThreads` | Hidden threads each window keeps followed for instant switching: 0–100 or `all` (default 20). |
| `ui.liveVoice` | The voice of live sessions (`sol` is pi's default; `:voice` completes the names). |
| `ui.showXdevNotices` | Whether MCP tool mount/unmount notices show in transcripts (default `false`). |
| `daemon.deleteArchivedAfter` | How long an archived thread stays before the daemon deletes it: `<n>m`/`h`/`d`/`w` (default `7d`), `never` or `0`. |
| `agents.maxDepth` | How deep subagents nest, 1–8 (default 2). Read when a thread's host starts. |
| `agents.codemode` | Whether agents get pi's `codemode` tool (default `true`). Read when a thread's host starts. |

`agents` is per workspace (the workspace's file overrides the user's); `ui` and `daemon` are daemon-wide and only the
user's init file declares them.

## From the window

`:theme [light|dark|system] [<theme>]` (the scheme is this window's, the theme every window's; arrows preview),
`:density compact|normal`, `:voice <voice>`, and `:set <key>=<value>` with `density`, `font_size`, `motion`,
`notifications`, `theme`, `skin`, `recent_threads`, `live_voice`, `fonts.prose|ui|code`, `delete_archived_after`,
`keymap.<keys>` or `keymap.<mode>.<keys>` (a command id, `""` removes the binding). Nothing is written: to keep one,
declare it in the user's `init.ts`. Over the protocol: `settings.set`; in a widget `useSettings()` / `useSetSettings()`.
