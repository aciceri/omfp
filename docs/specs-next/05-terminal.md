# 05 — Terminal

Daemon-owned PTY sessions as data sources for widgets. In omfp-next the terminal is an example module a workspace
copies, not a kernel feature; its rows land here when it is carried over.

| ID | Requirement |
| --- | --- |
| TRM-100 | `terminals.start { workspaceId, command, cwd?, cols, rows }` MUST start `sh -c <command>` on a PTY in the workspace folder (or a workspace-relative existing `cwd`) with `TERM=xterm-256color` and `COLORTERM=truecolor`, and return its memory-only session; `terminal/<id>` exposes its state, base64 output chunks and exit status. Absolute or parent-traversing `cwd`, zero dimensions and more than 400 columns or 200 rows MUST be refused. |
| TRM-101 | `terminals.input { terminalId, data }` MUST write the base64-decoded bytes to the PTY, `terminals.resize` MUST resize it, and `terminals.kill` MUST terminate it. Input and output are byte streams: terminal control sequences and non-UTF-8 bytes MUST survive transport. |
| TRM-102 | A terminal session MUST outlive widget unmounts and WebSocket reconnects while the daemon runs. Any authorized client with its id MAY subscribe and interact, and a new subscription MUST receive the bounded snapshot before live events. Sessions are not restored after a daemon restart. |
| TRM-103 | Terminal input MUST NOT be stored in topic state, logs or widget state. Raw output stays in memory only, at most 1 MiB per session, snapshots reporting the number of older bytes dropped. `terminals.screen` returns visible output to its caller only: the daemon MUST NOT add it to activity or persistent state. Frames carry the bytes base64 in JSON. |
| TRM-106 | `terminals.screen { terminalId, afterRevision?, waitMs? }` MUST return the visible screen as plain text, the zero-based cursor and its visibility, dimensions, alternate-screen flag, process status and a revision that advances on output, resize and exit; with `afterRevision` equal to the current one it MAY wait up to 30 s for a change. No scrollback beyond the 400×200 grid. |
| TRM-200 | A terminal started by an agent MUST keep that thread as provenance: stopping the thread (`thread.stop`, with `cascade` its spawned tree) MUST kill its terminals; removing a workspace MUST kill and forget its terminals; daemon shutdown kills every terminal. Terminals a window started stay. |
