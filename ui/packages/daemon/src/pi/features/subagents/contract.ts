/**
 * What the kernel's subagent methods (`features/subagents.ts`) and the thread host's subagents feature
 * (`pi/features/subagents.ts`) share, kept free of pi imports so the kernel does not load the pi SDK.
 */

/** Name of the thread feature that registers the subagent tools: subagents get their own instance of it. */
export const SUBAGENTS_FEATURE = "subagents";

/** Kernel → thread host: calls answering the protocol methods of the same name. */
export const SubagentHostMethods = {
  /** `null` → `{ subagents: SubagentSnapshot[] }`: every subagent the host started, running or ended. */
  list: "thread.subagents",
  /** `{ subagentId, text }` → `{}`: steers a running subagent; `not_found` when none runs with that id. */
  steer: "thread.subagent_steer",
  /** `{ subagentId }` → `{}`: cancels a running subagent and its own; `not_found` when none runs with that id. */
  cancel: "thread.subagent_cancel",
} as const;

/** Thread host → kernel: calls (through `kernel.call`, as the thread's agent). */
export const SubagentKernelMethods = {
  /** `{}` → `UserAgentsDir`: where the user's agent definitions are. */
  userDir: "subagents.user_dir",
} as const;

/** Result of `subagents.user_dir`. */
export interface UserAgentsDir {
  /** `<config>/agents`; `null` when the daemon has no config folder. */
  dir: string | null;
}

/** Params of the host's `thread.subagent_steer`. */
export interface HostSteerParams {
  subagentId: string;
  text: string;
}

/** Params of the host's `thread.subagent_cancel`. */
export interface HostCancelParams {
  subagentId: string;
}

/** The directory, inside the thread's session directory, holding one directory of session files per subagent id. */
export const SUBAGENT_SESSIONS = "subagents";

/**
 * Subagent ids: names of `[A-Za-z0-9_-]`, a nested subagent's id being its parent's id, `.`, its own name. A valid id is
 * also a safe directory name.
 */
export const SUBAGENT_ID = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

/**
 * Work a session still has coming that its agent must read (a background job whose end is yet to be delivered and
 * answered, `pi/features/background.ts`), by the session's extension API: a subagent does not end before its work is
 * done (AGT-393). Each piece leaves once it settles.
 */
const sessionWork = new WeakMap<object, Set<Promise<void>>>();

/** Keeps the session of `pi` from ending until `work` settled. */
export function holdSession(pi: object, work: Promise<void>): void {
  let pending = sessionWork.get(pi);
  if (pending === undefined) {
    pending = new Set();
    sessionWork.set(pi, pending);
  }
  const held = pending;
  const tracked = work.finally(() => held.delete(tracked));
  held.add(tracked);
}

/** The work the session of `pi` still has coming. */
export function heldWork(pi: object): Promise<void>[] {
  return [...(sessionWork.get(pi) ?? [])];
}

/** The host contexts of subagents' sessions (`subagents/runtime.ts`): their tool calls are not in the thread's chat. */
const subagentHosts = new WeakSet<object>();

/** Marks `host` as a subagent's. */
export function markSubagentHost(host: object): void {
  subagentHosts.add(host);
}

/** Whether `host` is a subagent's: what it shows in a tool call's card reaches nobody. */
export function isSubagentHost(host: object): boolean {
  return subagentHosts.has(host);
}
