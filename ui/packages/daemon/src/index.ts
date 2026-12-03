/**
 * `@omfp/daemon`: the TypeScript daemon of omfp (#396). `startDaemon` runs the kernel (store, workspaces, threads and
 * their supervised hosts) and its features behind the existing WebSocket protocol; `main.ts` is its command line.
 * Feature modules code against `KernelContext` (`kernel/context.ts`).
 */

export type { ModelChoice } from "./contracts.ts";
export type {
  CallContext,
  Feature,
  HttpHandler,
  HttpRoutes,
  KernelContext,
  MethodHandler,
  Principal,
  TopicProvider,
  WindowInfo,
} from "./kernel/context.ts";
export { type Daemon, type DaemonOptions, startDaemon } from "./kernel/daemon.ts";
export type { HostTiming } from "./kernel/workspaces.ts";
