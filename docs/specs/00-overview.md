# 00 — Overview and architecture

omfp runs on a TypeScript daemon: windows (web and the Electron desktop shell) talk only to the daemon over
WebSocket; the daemon runs pi in process. Its **kernel** (main thread) serves the protocol, routes methods, keeps the
store and supervises **hosts**, workers it can kill and restart in milliseconds: one per thread, holding that thread's
pi session, and one per workspace, running its `.omfp/init.ts` and live evals as cordis plugins (D-23, D-24, D-28,
D-29). Everything that is not kernel ships as a replaceable default or as an example.

| ID | Requirement |
| --- | --- |
| ARC-006 | A thread's visible state MUST derive from the `@omfp/core` reducer applied to its sequence of pi events (D-26). |
| ARC-011 | The reducer MUST NOT throw on any JSON value given as an event: a message of a `history` is kept on its role alone, and whatever its content is, tool calls are read only from blocks that are tool calls. What shows or reads a transcript (the chat, `thread://`, `omfp_thread_wait`, the live voice) MUST take any such content too: it uses the blocks that are blocks and text given as such, and leaves the rest out. |
