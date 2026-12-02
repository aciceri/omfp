/**
 * `@omfp/daemon`: the TypeScript daemon of omfp (#396). `startDaemon` runs the kernel (store, workspaces, threads and
 * their supervised hosts) behind the existing WebSocket protocol; `main.ts` is its command line.
 */

export type { ModelChoice } from "./contracts.ts";
export { type Daemon, type DaemonOptions, startDaemon } from "./kernel/daemon.ts";
export type { HostTiming } from "./kernel/workspaces.ts";
