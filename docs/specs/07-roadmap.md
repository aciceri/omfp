# 07 — Roadmap

Milestones and spikes of omfp on the TypeScript daemon, one line each. The requirements a milestone delivers are rows in the other specs,
each cited by a running test (TST-040); the milestones of the current omfp (M0…M19) are in
git history (the Rust-era `docs/specs/07-roadmap.md`).

```mermaid
flowchart LR
  S18[S-18 TS daemon on pi] --> M20[M20 Kernel and hosts]
  M20 --> M21[M21 Threads on pi] --> M24[M24 Agent tools]
  M20 --> M22[M22 Workspaces in code]
  M21 --> M23[M23 Credentials and login]
  M20 --> M25[M25 Tests without Rust]
  M21 & M22 & M23 & M24 & M25 --> M26[M26 Side by side]
  M26 --> M27[M27 Cutover]
```

## Milestones

| ID | Name | Status | Outcome |
| --- | --- | --- | --- |
| M20 | Kernel and hosts | in progress | The kernel serving the protocol, the store, and supervised thread and workspace workers with deadlines and heartbeats (D-24) |
| M21 | Threads on pi | in progress | One worker per thread holding a pi session; the UI's reducer on pi events (D-23, D-26) |
| M22 | Workspaces in code | in progress | `.omfp/init.ts` and the user init file as cordis plugins, `workspace.call`, live eval, `:reload-init` (D-28…D-32) |
| M23 | Credentials and login | in progress | omfp's own `auth.json`, login from the window, the default model (D-35) |
| M24 | Agent tools | in progress | Subagents (`task`), background jobs and `wait`, `ask` as a card, the `omfp_*` tools |
| M25 | Tests without Rust | in progress | `docs/specs`, the TypeScript spec-trace, the fake LLM and pi contract tests, coverage and mutation gates (D-37, D-38) |
| M26 | Side by side | done | The existing web UI on the TypeScript daemon, run beside the Rust omfp in its own places until it became omfp on omfp's places (D-40) |
| M27 | Cutover | planned | The Rust daemon, every crate and the Tauri shell removed (the desktop on Electron, D-25); the justfile and CI on the TypeScript tools; `docs/specs` replaced by this folder |

## Spikes

| ID | Question | Answer |
| --- | --- | --- |
| S-18 | Can a TypeScript daemon on the pi SDK replace the Rust daemon and omp: a kernel that never runs agent code, one supervised worker per thread holding a pi session, one per workspace loading `.omfp/init.ts` as a cordis plugin with live eval? | In progress (`ui/packages/daemon`, beside the Rust daemon): a worker stuck in a loop is cut off by its deadline or heartbeat and restarted in milliseconds |
