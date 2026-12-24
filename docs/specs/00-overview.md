# 00 — Overview and architecture

AI-assisted updates to the agent contracts by OpenAI Codex (GPT-6). Reasoning effort unavailable.

omfp runs on a TypeScript daemon: windows (web and the Electron desktop shell) talk only to the daemon over
WebSocket; the daemon runs pi in process. Its **kernel** (main thread) serves the protocol, routes methods, keeps the
store and supervises **hosts**, workers it can kill and restart in milliseconds: one per thread, holding that thread's
pi session, and one per workspace, running its `.omfp/init.ts` and live evals as cordis plugins (D-23, D-24, D-28,
D-29). Everything that is not kernel ships as a replaceable default or as an example.

| ID | Requirement |
| --- | --- |
| ARC-006 | A thread's visible state MUST derive from the `@omfp/core` reducer applied to its sequence of agent and daemon events (D-26). |
| ARC-011 | The reducer MUST NOT throw on any JSON value given as an event: a message of a `history` is kept on its role alone, and whatever its content is, tool calls are read only from blocks that are tool calls. |
| ARC-012 | A thread's state MUST be read-only to whatever reads it, in its fields, its lists, their entries and the content of its messages: the type checker refuses a write, and the reducer answers an event with a new value. |
| ARC-013 | Each harness MUST report activity in a common form. The daemon MUST reject worker attempts to change process state, unknown activity and invalid tool identities. The same turn MUST produce the same visible state on the live path and a v1 replay. |
| ARC-014 | The kernel and shared thread contract MUST use the installed harness for startup, history and optional tools. Only the chosen adapter assembles its worker request. A stored binding MUST select the same account revision on every restart or refuse the launch. |
