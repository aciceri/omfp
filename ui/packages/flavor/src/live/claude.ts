/** Claude Dictate and Read Aloud with a pi voice router (DMN-1608..DMN-1610, DMN-1617, DMN-1633, DMN-1635, DMN-1637, DMN-1640). */
import { fileURLToPath } from "node:url";
import { type Context, RpcFailure } from "@omfp/daemon/workspace";
import { createClaudeBrowser } from "./claude-browser.ts";
import { ClaudeCall } from "./claude-call.ts";
import { type ClaudeSession, createClaudeSessionStore } from "./claude-session.ts";
import { createClaudeWire } from "./claude-wire.ts";
import type { LiveThread } from "./types.ts";
import { createVoiceMemoryStore } from "./voice-memory.ts";
import type { VoiceRouterDeps } from "./voice-router.ts";
import { createVoiceRouterPi } from "./voice-router-pi.ts";
import { LIVE_SIGNAL } from "./window/names.ts";

export interface ClaudeLiveOptions {
  /** Absolute path to a local Chrome or Chromium executable. */
  binary: string;
  /** Identifier of the Claude organization. */
  orgId: string;
  /** Deprecated; each Dictate stream generates its own conversation identifier. */
  chatId?: string;
  /** Quiet PCM required by the Dictate fallback, in ms. Finite values clamp to 400–2000; otherwise 1000. */
  silenceMs?: number;
  /** Optional search override. The router always uses the selected thread's pi model and login; legacy `true` is accepted. */
  router?: true | { search?: VoiceRouterDeps["search"] };
}

const WINDOW_MODULE = fileURLToPath(new URL("./window/claude.tsx", import.meta.url));
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const LOGIN_WINDOW_MS = 5 * 60_000;
const LOGIN_POLL_MS = 700;
const LOGIN_REQUIRED = "Claude voice needs a session. Run :claude-login and finish signing in, then try the mic again.";

function params(raw: unknown): { threadId: string; [key: string]: unknown } {
  if (typeof raw !== "object" || raw === null || !("threadId" in raw) || typeof raw.threadId !== "string") {
    throw new RpcFailure("bad_request", "Claude voice requires a threadId.");
  }
  return { ...raw, threadId: raw.threadId };
}

export function claudeLive(ctx: Context, options: ClaudeLiveOptions): void {
  if (!UUID.test(options.orgId)) throw new Error("Claude voice requires a valid orgId UUID.");
  const browser = createClaudeBrowser({ binary: options.binary, dataDir: ctx.dataDir });
  const sessions = createClaudeSessionStore(ctx.dataDir);
  const memory = createVoiceMemoryStore(ctx.dataDir);
  const routerOptions = options.router;
  function routerFor(threadId: string, workspaceId: string) {
    const pi = createVoiceRouterPi(ctx, {
      workspaceId,
      model: async () => {
        let { model } = await ctx.call("thread.session", { threadId });
        if (!model) {
          await ctx.call("thread.state", { threadId });
          ({ model } = await ctx.call("thread.session", { threadId }));
        }
        const at = model?.indexOf("/") ?? -1;
        if (!model || at <= 0 || at === model.length - 1) throw new Error("This thread has no available voice model.");
        return model;
      },
    });
    const override = typeof routerOptions === "object" ? routerOptions.search : undefined;
    const search: VoiceRouterDeps["search"] =
      override ?? ((query, signal, onSources) => ctx.auth.voiceSearch(query, signal, onSources));
    return { pi, stream: pi.stream, complete: pi.complete, search, searchProvidesAnswer: override === undefined };
  }
  let loginPoll: ReturnType<typeof setTimeout> | undefined;
  let loginWatch: object | undefined;
  let latest: ClaudeSession | undefined;
  let save = Promise.resolve();
  function stopLoginWatch(): void {
    loginWatch = undefined;
    clearTimeout(loginPoll);
  }
  async function importSession(watch: object): Promise<void> {
    const found = await browser.readSession();
    if (!found || loginWatch !== watch) return;
    save = save
      .catch(() => undefined)
      .then(async () => {
        if (loginWatch !== watch || (latest?.cookie === found.cookie && latest.expiresAt === found.expiresAt)) return;
        await sessions.save(found);
        latest = found;
      });
    await save;
  }
  function watchLogin(watch: object, until: number): void {
    if (loginWatch !== watch) return;
    if (Date.now() >= until) {
      stopLoginWatch();
      return;
    }
    loginPoll = setTimeout(() => {
      void importSession(watch)
        .catch(() => undefined)
        .finally(() => watchLogin(watch, until));
    }, LOGIN_POLL_MS);
  }
  const calls = new Map<string, ClaudeCall>();
  const opening = new Map<string, { windowId: number }>();
  const errors = new Map<string, string>();
  const state = (threadId: string): LiveThread => ({
    session: calls.get(threadId)?.session ?? null,
    error: errors.get(threadId) ?? null,
  });
  const signal = (threadId: string) => {
    void ctx.threads.signal(threadId, LIVE_SIGNAL, state(threadId)).catch(() => undefined);
  };
  const stop = (threadId: string) => {
    opening.delete(threadId);
    calls.get(threadId)?.stop();
  };
  const stopAll = () => {
    for (const id of new Set([...calls.keys(), ...opening.keys()])) stop(id);
  };
  const owned = (threadId: string, windowId: number | null): ClaudeCall => {
    const call = calls.get(threadId);
    if (!call || call.owner.window !== windowId)
      throw new RpcFailure("conflict", "No Claude voice session is owned by this window.");
    return call;
  };

  ctx.window.load(WINDOW_MODULE);
  ctx.methods.define("live.claude.connect", async (raw, caller) => {
    const { threadId } = params(raw);
    if (caller.window === null) throw new RpcFailure("bad_request", "Claude voice is opened by a window.");
    if (calls.size !== 0 || opening.size !== 0)
      throw new RpcFailure("conflict", "A Claude voice session is already running.");
    const windowId = caller.window;
    const start = { windowId };
    opening.set(threadId, start);
    let call: ClaudeCall | undefined;
    let disposeRouter: (() => Promise<void>) | undefined;
    let follow: Awaited<ReturnType<typeof ctx.threads.follow>> | undefined;
    let latestSettled: boolean | undefined;
    const revisionOpen = () => call !== undefined && calls.get(threadId) === call && latestSettled !== true;
    try {
      // Resolve the cache before taking the thread snapshot; no I/O between following and constructing the call.
      await save.catch(() => undefined);
      const [session, restored] = await Promise.all([sessions.read(), memory.read(threadId)]);
      if (opening.get(threadId) !== start) throw new Error("Claude voice start cancelled.");
      if (!session) throw new RpcFailure("omp_error", LOGIN_REQUIRED);
      follow = await ctx.threads.follow(threadId, (event) => {
        if (event.kind === "process" && (event.state.state === "stopped" || event.state.state === "failed"))
          stop(threadId);
        if (event.kind === "history") call?.threadInput(undefined); // A replaced session invalidates a live binding.
        if (event.kind !== "pi") return;
        if (event.event.type === "agent_start" || event.event.type === "agent_settled") {
          latestSettled = event.event.type === "agent_settled";
          call?.settled(latestSettled, event.event.type === "agent_settled" && event.event.aborted);
        } else if (call && event.event.type === "message_start" && event.event.message.role === "user") {
          const { content, synthetic } = event.event.message;
          const text =
            typeof content === "string"
              ? content
              : content?.length === 1 && content[0]?.type === "text"
                ? content[0].text
                : undefined;
          call.threadInput(synthetic === true ? undefined : text);
        } else if (call && event.event.type === "message_end" && event.event.message.role === "assistant") {
          call.threadAssistantEnd(event.event.message);
        }
      });
      if (opening.get(threadId) !== start) throw new Error("Claude voice start cancelled.");
      if (follow.summary.readOnly)
        throw new RpcFailure("unauthorized", "Claude voice cannot send to a read-only thread.");
      const wire = createClaudeWire(() => {
        if (session.expiresAt !== 0 && session.expiresAt <= Date.now()) throw new Error(LOGIN_REQUIRED);
        return session.cookie;
      });
      const router = routerFor(threadId, follow.summary.workspaceId);
      disposeRouter = router.pi.dispose;
      call = new ClaudeCall({
        wire,
        orgId: options.orgId,
        owner: { client: caller.client, window: windowId },
        contextEnd: follow.state.transcript.length,
        settled: latestSettled ?? follow.state.settled,
        memory: {
          ...(restored === undefined ? {} : { restore: restored }),
          remember: (snapshot) => void memory.remember(threadId, snapshot),
        },
        ...(options.silenceMs === undefined ? {} : { silenceMs: options.silenceMs }),
        router,
        prompt: (text) => ctx.call("thread.prompt", { threadId, text }),
        revise: async (text, abort) => {
          abort.throwIfAborted();
          if (!revisionOpen()) {
            throw new Error("This voice request is no longer running.");
          }
          // The thread worker refuses an idle steer, even if the run ended after our last event.
          await ctx.call("thread.steer", { threadId, text, onlyWhileRunning: true });
        },
        changed: () => signal(threadId),
        ended: (error) => {
          void router.pi.dispose();
          if (calls.get(threadId) !== call) return;
          calls.delete(threadId);
          if (error !== undefined) errors.set(threadId, error);
          void follow?.stop();
          signal(threadId);
        },
      });
      calls.set(threadId, call);
      router.pi.warm();
      errors.delete(threadId);
      signal(threadId);
      await call.open();
      if (calls.get(threadId) !== call) throw new Error("Claude voice start cancelled.");
      return {};
    } catch (error) {
      if (call) call.fail(error);
      else {
        void disposeRouter?.();
        await follow?.stop();
      }
      if (error instanceof RpcFailure) throw error;
      throw new RpcFailure("omp_error", error instanceof Error ? error.message : "Could not open Claude voice.");
    } finally {
      if (opening.get(threadId) === start) opening.delete(threadId);
    }
  });
  ctx.methods.define("live.state", (raw) => state(params(raw).threadId));
  ctx.methods.define("live.stop", (raw) => {
    stop(params(raw).threadId);
    return {};
  });
  ctx.methods.define("live.mute", async (raw, caller) => {
    const { threadId, muted } = params(raw);
    if (typeof muted !== "boolean") throw new RpcFailure("bad_request", "live.mute requires a boolean.");
    await owned(threadId, caller.window).mute(muted);
    return { muted };
  });
  ctx.methods.define("live.claude.audio", async (raw, caller) => {
    const { threadId, audio } = params(raw);
    if (typeof audio !== "string" || audio.length > 4096 || !/^[\w+/]+={0,2}$/.test(audio)) {
      throw new RpcFailure("bad_request", "Invalid PCM packet.");
    }
    await owned(threadId, caller.window).audio(audio);
    return {};
  });
  ctx.methods.define("live.claude.finish", (raw, caller) => {
    owned(params(raw).threadId, caller.window).finish();
    return {};
  });
  ctx.methods.define("live.claude.interrupt", (raw, caller) => {
    owned(params(raw).threadId, caller.window).interrupt();
    return {};
  });
  ctx.methods.define("live.claude.playback", (raw, caller) => ({
    events: owned(params(raw).threadId, caller.window).playback(),
  }));
  ctx.methods.define("live.claude.played", async (raw, caller) => {
    await owned(params(raw).threadId, caller.window).played();
    return {};
  });
  ctx.methods.define("live.claude.login", async (_raw, caller) => {
    if (caller.window === null) throw new RpcFailure("bad_request", "Claude login is opened by a window.");
    stopLoginWatch();
    const watch = {};
    loginWatch = watch;
    await browser.login();
    try {
      await importSession(watch);
    } finally {
      watchLogin(watch, Date.now() + LOGIN_WINDOW_MS);
    }
    return {};
  });

  ctx.on("window/closed", (windowId) => {
    for (const [threadId, start] of opening) if (start.windowId === windowId) stop(threadId);
    for (const [threadId, call] of calls) if (call.owner.window === windowId) stop(threadId);
  });
  // Deletion while this plugin is unloaded sends no notice here; disk pruning bounds such snapshots.
  ctx.on("thread/stopped", async (threadId) => {
    stop(threadId);
    // Stop, archive and deletion deliver the same notice. Deletion removes the thread before this notice,
    // and thread.session reads without starting a stopped host. Keep memory on any inconclusive error.
    try {
      await ctx.call("thread.session", { threadId });
    } catch (error) {
      if (!(error instanceof RpcFailure) || error.code !== "not_found") return;
      errors.delete(threadId);
      await memory.forget(threadId);
    }
  });
  ctx.on("daemon/stopping", () => {
    stopLoginWatch();
    stopAll();
    void browser.close();
    return memory.flush();
  });
  ctx.effect(
    () => () => {
      stopLoginWatch();
      stopAll();
      void browser.close();
    },
    "Claude live calls",
  );
}
