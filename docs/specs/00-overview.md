# 00 — Overview and architecture

AI-assisted updates to the agent contracts by OpenAI Codex (GPT-6). Reasoning effort unavailable.

The window connects to a TypeScript daemon over WebSocket. The kernel routes methods, keeps the store and
supervises workers. One worker hosts each running thread. Its harness owns the conversation and the native
session ID. Pi runs in the worker. Codex uses app-server, Claude Code uses the Agent SDK and Antigravity
uses the local CLI over ACP. A separate worker per workspace runs `.omfp/init.ts` and live Cordis plugins (D-23, D-24, D-28, D-29).

The workspace can change how agents work together while their sessions stay open. The daemon owns the run's
limits, task order, approvals, stop decisions and publication receipts. Its scheduler can hand a new task to
another enrolled node. A continuation always goes back to its original account and thread. A handoff opens a
fresh thread with a summary the user selects.

| ID | Requirement |
| --- | --- |
| ARC-006 | A thread's visible state MUST derive from the `@omfp/core` reducer applied to its sequence of agent and daemon events (D-26). |
| ARC-011 | The reducer MUST NOT throw on any JSON value given as an event: a message of a `history` is kept on its role alone, and whatever its content is, tool calls are read only from blocks that are tool calls. |
| ARC-012 | A thread's state MUST be read-only to whatever reads it, in its fields, its lists, their entries and the content of its messages: the type checker refuses a write, and the reducer answers an event with a new value. |
| ARC-013 | Each harness MUST report activity in a common form. The daemon MUST reject worker attempts to change process state, unknown activity and invalid tool identities. The same turn MUST produce the same visible state on the live path and a v1 replay. |
| ARC-014 | The kernel and shared thread contract MUST use the installed harness for startup, history and optional tools. Only the chosen adapter assembles its worker request. A stored binding MUST select the same account revision on every restart or refuse the launch. |
