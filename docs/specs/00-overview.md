# 00 — Overview and architecture

omfp-next is omfp on a TypeScript daemon: windows (web and the Electron desktop shell) talk only to the daemon over
WebSocket; the daemon runs pi in process. Its **kernel** (main thread) serves the protocol, routes methods, keeps the
store and supervises **hosts**, workers it can kill and restart in milliseconds: one per thread, holding that thread's
pi session, and one per workspace, running its `.omfp/init.ts` and live evals as cordis plugins (D-23, D-24, D-28,
D-29). Everything that is not kernel ships as a replaceable default or as an example.

| ID | Requirement |
| --- | --- |
| ARC-006 | A thread's visible state MUST derive from the `@omfp/core` reducer applied to its sequence of pi events (D-26). |
