/**
 * What the core gives plugins beyond declarations (#396): windows call the user host's methods with `user.call`
 * (PRT-456, window-only), and the plugin hosts' calls to the kernel (`KernelMethodsForHosts`) get their answers here:
 *
 * - `kernel.auth_token` (`ctx.auth.token`, the user host only): the current access token of one of pi's providers from
 *   omfp's pi auth store, an OAuth token refreshed as pi refreshes it (DMN-1225);
 * - `kernel.thread_follow` / `kernel.thread_unfollow` (`ctx.threads.follow`): a thread's state and summary, then its
 *   events as `host.thread_event` notices until unfollowed or the host exits; a workspace host follows its own
 *   workspace's threads only (DMN-1226);
 * - `kernel.thread_signal` (`ctx.threads.signal`): a `signal` transient frame on `thread/<id>` (DMN-1226);
 * - `kernel.prepare_thread_voice_log` / `kernel.thread_voice_log` (user host only): open pi on a successful Live
 *   connection and record the transcript when it ends (DMN-1669).
 *
 * It also tells the plugin hosts about lifecycle (`host.lifecycle`, DMN-1227): a window closing (the user host and
 * every running workspace host) and a thread stopped, archived or deleted (the user host and its workspace's host
 * when running); the daemon stopping is the kernel's `workspace.stopping` call.
 */

import { join } from "node:path";
import {
  type AuthToken,
  type FollowedThread,
  type HostLifecycle,
  HostNotices,
  KernelMethodsForHosts,
  type ThreadEventOf,
  type ThreadFollow,
  ThreadMethods,
  type ThreadSignal,
  type ThreadUnfollow,
} from "../contracts.ts";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { LONG_CALL_DEADLINE_MS } from "../kernel/threads.ts";
import { createModelRuntime } from "../pi/models.ts";
import { RpcFailure } from "../rpc.ts";
import { voiceLogTurns } from "../voice-log.ts";

/** How many plugin follows each thread has, per kernel. */
const followCounts = new WeakMap<KernelContext, Map<string, number>>();

/**
 * Whether a plugin follows thread `threadId` now (`ctx.threads.follow`): it acts on the thread (a live voice call), so
 * restarting its host for a reload would cut that short.
 */
export function isFollowed(k: KernelContext, threadId: string): boolean {
  return (followCounts.get(k)?.get(threadId) ?? 0) > 0;
}

export function install(k: KernelContext): void {
  const agentDir = join(k.paths.dataDir, "pi-agent");
  const counts = new Map<string, number>();
  followCounts.set(k, counts);
  /** The follows of each host, by follow id: what stops each. */
  const follows = new Map<string, Map<string, () => void>>();
  const unfollowAll = (key: string) => {
    for (const stop of follows.get(key)?.values() ?? []) stop();
    follows.delete(key);
  };

  k.methods.define("user.call", (raw, call) => {
    const params = new Params("user.call", raw);
    return k.user.call(params.string("method"), params.raw("params") ?? null, {
      client: call.client,
      window: call.connection,
    });
  });

  k.hosts.handle(KernelMethodsForHosts.authToken, async (from, raw) => {
    if (from.kind !== "user") throw new RpcFailure("unauthorized", "only the user host reads access tokens");
    const { providerId } = raw as AuthToken;
    const auth = await (await createModelRuntime(agentDir, k.user.registry.modelProviders)).getAuth(providerId);
    return auth?.auth.apiKey ?? null;
  });

  k.hosts.handle(KernelMethodsForHosts.follow, async (from, raw): Promise<FollowedThread> => {
    const { followId, threadId } = raw as ThreadFollow;
    const thread = k.threads.require(threadId);
    if (from.kind === "workspace" && thread.workspace.id !== from.workspace.id) {
      throw new RpcFailure("unauthorized", `thread ${threadId} is not of workspace ${from.workspace.name}`);
    }
    const key = from.kind === "user" ? "user" : `workspace/${from.workspace.id}`;
    const own = follows.get(key) ?? new Map<string, () => void>();
    follows.set(key, own);
    own.get(followId)?.();
    // Reserved before the hydration: an unfollow, a newer follow of the same id or the host's exit meanwhile cancels
    // it, and nothing is installed afterwards.
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
    };
    own.set(followId, cancel);
    try {
      await thread.hydrate();
    } catch (error) {
      if (own.get(followId) === cancel) own.delete(followId);
      throw error;
    }
    if (cancelled) throw new RpcFailure("conflict", `the follow of thread ${threadId} was cancelled`);
    const notify = (event: ThreadEventOf) =>
      from.kind === "user"
        ? k.user.notify(HostNotices.threadEvent, event)
        : from.workspace.notifyRunning(HostNotices.threadEvent, event);
    const unsubscribe = k.threads.onThreadEvent(thread.id, (event) => notify({ followId, event }));
    counts.set(thread.id, (counts.get(thread.id) ?? 0) + 1);
    own.set(followId, () => {
      unsubscribe();
      const left = (counts.get(thread.id) ?? 1) - 1;
      if (left > 0) counts.set(thread.id, left);
      else counts.delete(thread.id);
    });
    return {
      state: JSON.parse(JSON.stringify(thread.state, thread.inlineImage.bind(thread))),
      summary: thread.summary(),
    };
  });

  k.hosts.handle(KernelMethodsForHosts.unfollow, (from, raw) => {
    const { followId } = raw as ThreadUnfollow;
    const own = follows.get(from.kind === "user" ? "user" : `workspace/${from.workspace.id}`);
    own?.get(followId)?.();
    own?.delete(followId);
    return null;
  });

  k.hosts.handle(KernelMethodsForHosts.signal, (from, raw) => {
    const { threadId, name, data } = raw as ThreadSignal;
    const thread = k.threads.require(threadId);
    if (from.kind === "workspace" && thread.workspace.id !== from.workspace.id) {
      throw new RpcFailure("unauthorized", `thread ${threadId} is not of workspace ${from.workspace.name}`);
    }
    k.topics.transient(`thread/${thread.id}`, { kind: "signal", name, data });
    return null;
  });

  const voiceThread = (params: Params) => {
    const thread = k.threads.require(params.string("threadId"));
    if (thread.row.archivedAt !== null) throw new RpcFailure("conflict", `thread ${thread.id} is archived`);
    return thread;
  };
  k.hosts.handle(KernelMethodsForHosts.prepareVoiceLog, async (from, raw) => {
    if (from.kind !== "user") throw new RpcFailure("unauthorized", "only the user host prepares voice logs");
    const thread = voiceThread(new Params(KernelMethodsForHosts.prepareVoiceLog, raw));
    await thread.start();
    return null;
  });
  k.hosts.handle(KernelMethodsForHosts.recordVoiceLog, async (from, raw) => {
    if (from.kind !== "user") throw new RpcFailure("unauthorized", "only the user host records voice logs");
    const params = new Params(KernelMethodsForHosts.recordVoiceLog, raw);
    const turns = voiceLogTurns(params.raw("turns"));
    return voiceThread(params).callRunning(ThreadMethods.recordVoiceLog, { turns }, LONG_CALL_DEADLINE_MS);
  });

  // A host that went away lost its follows; it starts again from scratch.
  k.user.onExited(() => unfollowAll("user"));
  k.workspaces.onHostExited((workspace) => unfollowAll(`workspace/${workspace.id}`));
  k.workspaces.onRemoved((workspace) => unfollowAll(`workspace/${workspace.id}`));

  const tell = (notice: HostLifecycle, workspaceId?: string) => {
    k.user.notify(HostNotices.lifecycle, notice);
    for (const workspace of k.workspaces.list()) {
      if (workspaceId === undefined || workspace.id === workspaceId) {
        workspace.notifyRunning(HostNotices.lifecycle, notice);
      }
    }
  };
  k.windows.onClosed((windowId) => tell({ event: "window/closed", windowId }));
  k.threads.onStopped((thread) => tell({ event: "thread/stopped", threadId: thread.id }, thread.workspace.id));
}
