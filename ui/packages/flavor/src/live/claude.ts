/** Experimental Claude Dictate and Read Aloud backend for the existing live voice panel (DMN-1605, DMN-1606). */
import { fileURLToPath } from "node:url";
import { type Context, RpcFailure } from "@omfp/daemon/workspace";
import { createClaudeBrowser } from "./claude-browser.ts";
import { ClaudeCall, claudeSpeechEvent } from "./claude-call.ts";
import type { LiveThread } from "./types.ts";
import { LIVE_SIGNAL } from "./window/names.ts";

export interface ClaudeLiveOptions {
  /** Absolute path to a local Chrome or Chromium executable. */
  binary: string;
  /** Identifiers of a Claude organization and a dedicated scratch conversation in it. */
  orgId: string;
  chatId: string;
}

const WINDOW_MODULE = fileURLToPath(new URL("./window/claude.tsx", import.meta.url));
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function params(raw: unknown): { threadId: string; [key: string]: unknown } {
  if (typeof raw !== "object" || raw === null || !("threadId" in raw) || typeof raw.threadId !== "string") {
    throw new RpcFailure("bad_request", "Claude voice requires a threadId.");
  }
  return { ...raw, threadId: raw.threadId };
}

export function claudeLive(ctx: Context, options: ClaudeLiveOptions): void {
  if (!UUID.test(options.orgId) || !UUID.test(options.chatId))
    throw new Error("Claude voice requires valid orgId and chatId UUIDs.");
  const browser = createClaudeBrowser({ binary: options.binary, dataDir: ctx.dataDir });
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
    let follow: Awaited<ReturnType<typeof ctx.threads.follow>> | undefined;
    try {
      follow = await ctx.threads.follow(threadId, (event) => {
        if (event.kind === "process" && (event.state.state === "stopped" || event.state.state === "failed"))
          stop(threadId);
        if (event.kind === "pi" && call) {
          if (event.event.type === "agent_start") call.settled(false);
          else if (event.event.type === "agent_settled") call.settled(true);
          else {
            const speech = claudeSpeechEvent(event.event);
            if (speech !== undefined) call.speak(speech);
          }
        }
      });
      if (opening.get(threadId) !== start) throw new Error("Claude voice start cancelled.");
      if (follow.summary.readOnly)
        throw new RpcFailure("unauthorized", "Claude voice cannot send to a read-only thread.");
      call = new ClaudeCall({
        browser,
        orgId: options.orgId,
        chatId: options.chatId,
        owner: { client: caller.client, window: windowId },
        contextEnd: follow.state.transcript.length,
        settled: follow.state.settled,
        prompt: (text) => ctx.call("thread.prompt", { threadId, text }),
        changed: () => signal(threadId),
        ended: (error) => {
          if (calls.get(threadId) !== call) return;
          calls.delete(threadId);
          if (error !== undefined) errors.set(threadId, error);
          void follow?.stop();
          signal(threadId);
        },
      });
      calls.set(threadId, call);
      errors.delete(threadId);
      signal(threadId);
      await call.open();
      if (calls.get(threadId) !== call) throw new Error("Claude voice start cancelled.");
      return {};
    } catch (error) {
      if (call) call.fail(error);
      else await follow?.stop();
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
  ctx.methods.define("live.claude.playback", (raw, caller) => ({
    events: owned(params(raw).threadId, caller.window).playback(),
  }));
  ctx.methods.define("live.claude.played", async (raw, caller) => {
    await owned(params(raw).threadId, caller.window).played();
    return {};
  });
  ctx.methods.define("live.claude.login", async (_raw, caller) => {
    if (caller.window === null) throw new RpcFailure("bad_request", "Claude login is opened by a window.");
    await browser.login();
    return {};
  });

  ctx.on("window/closed", (windowId) => {
    for (const [threadId, start] of opening) if (start.windowId === windowId) stop(threadId);
    for (const [threadId, call] of calls) if (call.owner.window === windowId) stop(threadId);
  });
  ctx.on("thread/stopped", stop);
  ctx.on("daemon/stopping", () => {
    stopAll();
    void browser.close();
  });
  ctx.effect(
    () => () => {
      stopAll();
      void browser.close();
    },
    "Claude live calls",
  );
}
