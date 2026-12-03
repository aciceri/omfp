/** Hand-built protocol DTOs for view-model and widget tests (the TS twin of the Dioxus `test_support`). */

import type {
  JobDefinition,
  JobView,
  KeymapEntry,
  Provenance,
  RunInfo,
  Settings,
  ThreadSummary,
  Workspace,
  WorkspaceFolder,
} from "@omfp/protocol";
import { BINDINGS } from "../../../flavor/src/keys.ts";
import { DEFAULT_LAYOUT, SLOTS } from "../../../flavor/src/layout.ts";
import { UI } from "../../../flavor/src/settings.ts";
import { type Binding, CORE_BINDINGS } from "../../src/keymap/keymap.ts";
import type { ThreadFilter } from "../../src/vm/threads.ts";

/** The window's keys with the default flavor loaded: the core's, then `@omfp/flavor`'s over them. */
export const DEFAULT_BINDINGS: readonly Binding[] = [...CORE_BINDINGS, ...BINDINGS];

/** The daemon's settings when the user's init file loads the default flavor: its look, keys, slots and view. */
export const FLAVOR_SETTINGS: Settings = {
  ui: { ...UI },
  keymap: BINDINGS.map(
    ({ args, ...binding }): KeymapEntry => ({ ...binding, ...(args === undefined ? {} : { args: [...args] }) }),
  ),
  shell: { ...SLOTS },
  views: { default: { id: "default", title: "Default", layout: DEFAULT_LAYOUT } },
  error: null,
};

/** A workspace's views manifest with the default flavor loaded: its default view and the shell's slots. */
export const FLAVOR_MANIFEST = {
  default: "default",
  views: { default: { title: "Default", layout: DEFAULT_LAYOUT } },
  shell: { ...SLOTS },
};

export const provenance: Provenance = { createdBy: { kind: "user" }, client: "omfp/web" };

/** The left column without a query or a spawned tree. */
export const NO_FILTER: ThreadFilter = { query: "", conversation: new Map() };

/** Top-level folder `name` of the workspace folder `/work/<workspace>`; a symlink to `target` when given. */
export function folder(workspace: string, name: string, target?: string): WorkspaceFolder {
  return { name, path: `/work/${workspace}/${name}`, ...(target === undefined ? {} : { target }) };
}

/** A folder `/work/<id>` named `id` holding `folders`. */
export function workspace(id: string, folders: WorkspaceFolder[] = [], threadIds: string[] = []): Workspace {
  return { id, name: id, path: `/work/${id}`, folders, threadIds, provenance, createdAt: 1, position: 0 };
}

/** An idle running thread in `workspaceId`. */
export function thread(
  id: string,
  title: string,
  workspaceId: string,
  extra: Partial<ThreadSummary> = {},
): ThreadSummary {
  return {
    id,
    title,
    titleSource: title === "" ? "placeholder" : "set",
    workspaceId,
    process: { state: "running" },
    settled: true,
    needsAttention: false,
    provenance,
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
    position: 0,
    ...extra,
  };
}

/** A run of the declared job `job` of `w1` running `make <job>` (`sleep 60` for a transient one), running since 1000
 * (PRT-201). */
export function runInfo(id: string, job: string | null, extra: Partial<RunInfo> = {}): RunInfo {
  return {
    id,
    workspaceId: "w1",
    job,
    command: job === null ? "sleep 60" : `make ${job}`,
    trigger: "manual",
    startedBy: null,
    threadId: null,
    startedAt: 1000,
    endedAt: null,
    status: "running",
    reason: null,
    exitCode: null,
    signal: null,
    ...extra,
  };
}

/** An idle manual job `name` running `make <name>`, its defaults filled in (PRT-200). */
export function jobView(name: string, job: Partial<JobDefinition> = {}, extra: Partial<JobView> = {}): JobView {
  return {
    name,
    job: {
      trigger: "manual",
      missed: "skip",
      restart: "always",
      enabled: true,
      command: `make ${name}`,
      ...job,
    },
    status: "idle",
    run: null,
    lastRun: null,
    nextAt: null,
    ...extra,
  };
}
