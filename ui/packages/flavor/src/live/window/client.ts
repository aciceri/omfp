/**
 * Live voice in the window (UI-180..UI-188, UI-1300): {@link LiveClient} holds this window's one call over a media
 * adapter and the live voice of the threads the window shows, as the plugin reports it
 * (`live.state`, then the `live` signal of each change). The window sends `live.stop` when its peer fails or closes,
 * on the end key, on a thread switch and on unload. The plugin's methods are user-host methods (`user.call`).
 */

import { callUser, DRAFT_THREAD, daemonMessage, type OmfpHost, onThreadSignal, SELECTED_THREAD } from "omfp/sdk";
import type { LiveSession, LiveThread } from "../types.ts";
import { type LiveLink, type LiveMedia, LiveOpenError, type LivePlaybackProgress } from "./media.ts";
import { LIVE_SIGNAL } from "./names.ts";
import { type Levels, SILENT_SOURCE, type SpectrumSource } from "./spectrum.tsx";
import { text } from "./strings.ts";
import { IDLE, type LiveSupport, type LocalLive, liveAvailable, NO_LIVE } from "./vm.ts";

/** The remote voice counts as speaking above this RMS … */
const SPEAKING_LEVEL = 0.015;
/** … and for this long after (UI-184). */
const SPEAKING_HOLD_MS = 350;
/** Keep recent assistant timings in this call only; Claude retains at most 64 finalized transcript lines. */
const MAX_PLAYBACK_TURNS = 64;

/** This window's call, the errors the user dismissed and the threads' live voice, by thread. */
export interface LiveSnapshot {
  readonly local: LocalLive;
  readonly dismissed: Readonly<Record<string, string>>;
  readonly threads: ReadonlyMap<string, LiveThread>;
  /** Local-only progress for the owner window's current call, keyed by assistant LiveLine.turn (UI-1312). */
  readonly playback?: Readonly<Record<string, LivePlaybackProgress>>;
}

/** A thread {@link LiveClient.start} makes once the window holds what the call needs: the draft thread's (UI-023). */
export interface NewLiveThread {
  /** Creates the thread and selects it: its id, or `undefined` when that failed (`create` reports it) or gave up. */
  create(start: LiveCreation): Promise<string | undefined>;
  /** Reports a start that failed before the thread existed: no live path here, the microphone or the peer. */
  fail(message: string): void;
  /** Whether the window still shows what the start began from (the draft pressed), asked whenever the draft changes
   * until the thread exists: false ends the start at once. */
  shown(): boolean;
}

/** What {@link NewLiveThread.create} knows of its start. */
export interface LiveCreation {
  /** Whether the start still runs: false once it ended (the mic pressed again, another thread shown, the page left),
   * when nothing may be created. */
  running(): boolean;
  /** Says the thread exists, before it is selected: the window may show it; anything else shown ends the start. */
  created(threadId: string): void;
}

/** Where {@link LiveClient.start} opens its call: an existing thread, or a new one. */
export type LiveTarget = string | NewLiveThread;

/** A {@link LiveThread} as the plugin sent it, checked; `undefined` when it is not one. */
function liveThread(data: unknown): LiveThread | undefined {
  if (typeof data !== "object" || data === null || !("session" in data) || !("error" in data)) {
    return undefined;
  }
  const { session, error } = data;
  if (error !== null && typeof error !== "string") {
    return undefined;
  }
  if (session !== null && (typeof session !== "object" || !("owner" in session) || !("transcript" in session))) {
    return undefined;
  }
  // Checked as far as the window reads it; the plugin sends the rest as typed.
  return data as LiveThread;
}

/** This window's live call (at most one) and the threads' live voice, read by the components through `subscribe`. */
export class LiveClient {
  readonly #host: OmfpHost;
  readonly #media: LiveMedia;
  #snapshot: LiveSnapshot = { local: IDLE, dismissed: {}, threads: new Map() };
  readonly #listeners = new Set<() => void>();
  /** What the open call holds, and what it retains while open. */
  #link: LiveLink | undefined;
  #abort: AbortController | undefined;
  #release: (() => void)[] = [];
  /** The thread's live voice showed this window's call: from then on its absence means it ended. */
  #seen = false;
  /** The open call's peer reached `connected`. */
  #connected = false;
  #speakingUntil = 0;
  /** The threads followed (`follow`), with how many follow each and what stops it. */
  readonly #followed = new Map<string, { count: number; stop: () => void }>();
  /** The `live.state` asked of each thread and not answered yet; a signal coming first makes its answer stale. */
  readonly #asked = new Map<string, object>();

  constructor(host: OmfpHost, media: LiveMedia) {
    this.#host = host;
    this.#media = media;
  }

  readonly getSnapshot = (): LiveSnapshot => this.#snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  support(): LiveSupport {
    return this.#media.support();
  }

  /** What the spectrum draws: the open call's analysers, else silence. */
  source(): SpectrumSource {
    return this.#link?.source ?? SILENT_SOURCE;
  }

  /** The live voice of `threadId` as known now. */
  thread(threadId: string): LiveThread {
    return this.#snapshot.threads.get(threadId) ?? NO_LIVE;
  }

  /**
   * Follows the live voice of `threadId` (its `live` signals) and asks it again (`live.state`); call it again after
   * a reconnection, since signals sent meanwhile were lost. Returns its end.
   */
  follow(threadId: string): () => void {
    const followed = this.#followed.get(threadId);
    if (followed === undefined) {
      const stop = onThreadSignal(this.#host, threadId, LIVE_SIGNAL, (data) => {
        const live = liveThread(data);
        if (live !== undefined) {
          this.#asked.delete(threadId);
          this.#setThread(threadId, live);
        }
      });
      this.#followed.set(threadId, { count: 1, stop });
    } else {
      followed.count += 1;
    }
    const asked = {};
    this.#asked.set(threadId, asked);
    callUser<LiveThread>(this.#host, "live.state", { threadId }).then(
      (live) => {
        if (this.#asked.get(threadId) === asked) {
          this.#asked.delete(threadId);
          this.#setThread(threadId, liveThread(live) ?? NO_LIVE);
        }
      },
      () => {
        // The plugin went (`live: false`, a reload): nothing shows.
        if (this.#asked.get(threadId) === asked) {
          this.#asked.delete(threadId);
        }
      },
    );
    let done = false;
    return () => {
      const known = this.#followed.get(threadId);
      if (done || known === undefined) {
        return;
      }
      done = true;
      known.count -= 1;
      if (known.count === 0) {
        known.stop();
        this.#followed.delete(threadId);
      }
    };
  }

  /**
   * Starts a call on `target`, a thread or one {@link NewLiveThread} makes: microphone, then the adapter's connect.
   * Ends this window's other call first. The microphone opens at
   * once, before anything is awaited: browsers grant it reliably only within the press (Safari); a new thread is made
   * after it (UI-023). A failure shows in the thread's panel (UI-186), or through the new thread's `fail` before the
   * thread exists.
   */
  async start(target: LiveTarget): Promise<void> {
    const support = this.#media.support();
    if (!liveAvailable(support)) {
      this.#failed(target, text[support]);
      return;
    }
    this.end();
    const abort = new AbortController();
    this.#abort = abort;
    const starting: LocalLive = { kind: "starting", threadId: typeof target === "string" ? target : undefined };
    this.#set(starting);
    this.#seen = false;
    this.#connected = false;
    this.#speakingUntil = 0;
    // Until the call opens on its thread, showing another thread (a new thread's start: anything but the draft, then
    // the new thread), dropping the draft pressed or leaving the page ends the start at once, the microphone
    // with it.
    const watch = this.#watchShown(starting, target);
    let link: LiveLink | undefined;
    let threadId: string | undefined;
    try {
      try {
        link = await this.#media.open({
          signal: abort.signal,
          onReady: () => this.#ready(link),
          onError: (error) => this.#mediaError(link, error),
          onPlayback: (turn, progress) => {
            if (link && this.#link === link && !abort.signal.aborted) this.#setPlayback(turn, progress);
          },
        });
      } catch (error) {
        if (this.#snapshot.local === starting) {
          this.#close();
          const stage = error instanceof LiveOpenError ? error.stage : "peer";
          this.#failed(target, text[stage](daemonMessage(error)));
        }
        return;
      }
      if (this.#snapshot.local !== starting) {
        link.close();
        return;
      }
      threadId = typeof target === "string" ? target : await this.#create(target, starting, link, watch.show);
    } finally {
      watch.stop();
    }
    if (threadId !== undefined) {
      await this.#connect(threadId, link);
    }
  }

  /**
   * Makes the thread of a start once the window holds what its call needs: its id, now the call's; `undefined` when
   * that failed or the start ended meanwhile. The window holds `link` meanwhile, so ending the start releases the
   * microphone at once, not when the thread exists.
   */
  async #create(
    thread: NewLiveThread,
    starting: LocalLive,
    link: LiveLink,
    show: (threadId: string) => void,
  ): Promise<string | undefined> {
    this.#link = link;
    const threadId = await thread.create({
      running: () => this.#snapshot.local === starting,
      created: show,
    });
    if (this.#snapshot.local === starting && threadId !== undefined) {
      this.#set({ kind: "starting", threadId });
      return threadId;
    }
    if (this.#link === link) {
      this.#close();
    }
    if (this.#snapshot.local === starting) {
      this.#set(IDLE);
    }
    return undefined;
  }

  /**
   * Ends the start `starting` when the window leaves the page or shows another thread than now (the draft: none) or
   * than the one `show` names; for a new thread, also once `target.shown()` is false when the draft changes (the draft
   * pressed replaced or dismissed), until `show` (the thread exists, its draft is done). Until `stop`.
   */
  #watchShown(starting: LocalLive, target: LiveTarget): { show(threadId: string): void; stop(): void } {
    const store = this.#host.window;
    let shown = store.get(SELECTED_THREAD);
    const end = () => {
      if (this.#snapshot.local === starting) {
        this.end();
      }
    };
    const unsubscribe = store.subscribe(SELECTED_THREAD, () => {
      if (store.get(SELECTED_THREAD) !== shown) {
        end();
      }
    });
    let unsubscribeDraft =
      typeof target === "string"
        ? () => {}
        : store.subscribe(DRAFT_THREAD, () => {
            if (!target.shown()) {
              end();
            }
          });
    window.addEventListener("pagehide", end);
    return {
      show: (threadId) => {
        shown = threadId;
        unsubscribeDraft();
        unsubscribeDraft = () => {};
      },
      stop: () => {
        unsubscribe();
        unsubscribeDraft();
        window.removeEventListener("pagehide", end);
      },
    };
  }

  /** Connects the opened local media to its backend on `threadId`. */
  async #connect(threadId: string, link: LiveLink): Promise<void> {
    this.#open(threadId, link);
    try {
      await link.connect(this.#host, threadId);
    } catch (error) {
      if (this.#link === link) {
        // Unlike a connect refusal, a local setup error after the backend accepted requires a stop.
        if (error instanceof LiveOpenError) {
          this.#stop(threadId);
        }
        this.#close();
        const message = daemonMessage(error);
        this.#set({
          kind: "failed",
          threadId,
          message: error instanceof LiveOpenError ? text[error.stage](message) : message,
        });
      }
      return;
    }
    if (this.#link === link) {
      this.#set({ kind: "running", threadId, connected: this.#connected, speaking: false, muted: false });
      this.#check();
    }
  }

  /**
   * A start that failed before its call ran: in the thread's panel (UI-186); a thread not made yet has no panel, so
   * its `fail` reports it and the window holds nothing.
   */
  #failed(target: LiveTarget, message: string): void {
    if (typeof target === "string") {
      this.#set({ kind: "failed", threadId: target, message });
      return;
    }
    const local = this.#snapshot.local;
    if (local.kind === "starting" && local.threadId === undefined) {
      this.#set(IDLE);
    }
    target.fail(message);
  }

  /** Ends this window's call (the end key, a thread switch, unload): `live.stop`, then closes it. */
  end(): void {
    const local = this.#snapshot.local;
    if (local.kind !== "starting" && local.kind !== "running") {
      return;
    }
    // A call still starting may reach the endpoint yet: stop it either way.
    this.#close();
    this.#set(IDLE);
    if (local.threadId !== undefined) {
      this.#stop(local.threadId);
    }
  }

  /** Ends the call of thread `threadId`, this window's or another's (UI-182). */
  endThread(threadId: string): void {
    const local = this.#snapshot.local;
    if ((local.kind === "starting" || local.kind === "running") && local.threadId === threadId) {
      this.end();
    } else {
      this.#stop(threadId);
    }
  }

  /** Mutes or unmutes this window's running call (UI-183): the local track, then `live.mute`. */
  toggleMute(): void {
    const local = this.#snapshot.local;
    if (local.kind !== "running") {
      return;
    }
    const muted = !local.muted;
    this.#link?.setMuted(muted);
    this.#set({ ...local, muted });
    callUser(this.#host, "live.mute", { threadId: local.threadId, muted }).catch(() => {
      // Refused without a call (`conflict`): the call ended meanwhile and its end closes it.
    });
  }

  get canFinish(): boolean {
    const local = this.#snapshot.local;
    return (
      this.#link?.finish !== undefined &&
      local.kind === "running" &&
      local.connected &&
      !local.muted &&
      this.#ownSession(local.threadId)?.phase === "listening"
    );
  }

  /** Finishes the current utterance, not the call. */
  finish(): Promise<void> | undefined {
    return this.canFinish ? this.#link?.finish?.() : undefined;
  }

  /**
   * The levels the spectrum read (every frame, or four times a second below motion `full`): `speaking` while the
   * remote voice is audible (UI-184; the voice reports no `speaking` phase).
   */
  readonly noteLevels = (levels: Levels): void => {
    const local = this.#snapshot.local;
    if (local.kind !== "running") {
      return;
    }
    const now = this.#media.now();
    if (levels.remote > SPEAKING_LEVEL) {
      this.#speakingUntil = now + SPEAKING_HOLD_MS;
    }
    const speaking = now < this.#speakingUntil;
    if (speaking !== local.speaking) {
      this.#set({ ...local, speaking });
    }
  };

  /** Hides the failure shown on `threadId`: this window's failed start, and `message`, the thread's error. */
  dismiss(threadId: string, message: string): void {
    const local = this.#snapshot.local;
    this.#snapshot = {
      ...this.#snapshot,
      local: local.kind === "failed" && local.threadId === threadId ? IDLE : local,
      dismissed: { ...this.#snapshot.dismissed, [threadId]: message },
    };
    this.#emit();
  }

  /** Ends this window's call and stops following threads: the window module goes. */
  dispose(): void {
    this.end();
    for (const { stop } of this.#followed.values()) {
      stop();
    }
    this.#followed.clear();
    this.#listeners.clear();
  }

  #open(threadId: string, link: LiveLink): void {
    this.#link = link;
    const unload = () => this.end();
    window.addEventListener("pagehide", unload);
    const store = this.#host.window;
    this.#release = [
      this.#host.topics.retain(`thread/${threadId}`),
      this.follow(threadId),
      store.subscribe(SELECTED_THREAD, () => {
        if (store.get(SELECTED_THREAD) !== threadId) {
          this.end();
        }
      }),
      () => window.removeEventListener("pagehide", unload),
    ];
  }

  #close(): void {
    const link = this.#link;
    this.#link = undefined;
    this.#abort?.abort();
    this.#abort = undefined;
    if (this.#snapshot.playback !== undefined) {
      const { playback: _, ...snapshot } = this.#snapshot;
      this.#snapshot = snapshot;
    }
    for (const release of this.#release) {
      release();
    }
    this.#release = [];
    link?.close();
  }

  #stop(threadId: string): void {
    callUser(this.#host, "live.stop", { threadId }).catch((error: unknown) => {
      // Shown unless a new call started meanwhile.
      if (this.#snapshot.local.kind === "idle") {
        this.#set({ kind: "failed", threadId, message: text.stopFailed(daemonMessage(error)) });
      }
    });
  }

  #ownSession(threadId: string): LiveSession | undefined {
    const session = this.thread(threadId).session;
    const connection = this.#host.frames.getSnapshot().connection;
    return session !== null && connection.kind === "connected" && session.owner.window === connection.hello.connection
      ? session
      : undefined;
  }

  /** Closes the call once the thread's live voice shows it ended (its end, another owner). */
  #check(): void {
    const local = this.#snapshot.local;
    if (local.kind !== "running") {
      return;
    }
    const session = this.#ownSession(local.threadId);
    if (session !== undefined) {
      this.#seen = true;
      this.#link?.setSession?.(session);
    } else if (this.#seen) {
      this.#close();
      this.#set(IDLE);
    } else {
      this.#link?.setSession?.(null);
    }
  }

  #ready(link: LiveLink | undefined): void {
    if (link === undefined || this.#link !== link) {
      return;
    }
    this.#connected = true;
    const local = this.#snapshot.local;
    if (local.kind === "running" && !local.connected) {
      this.#set({ ...local, connected: true });
    }
  }

  #mediaError(link: LiveLink | undefined, error?: Error): void {
    if (link === undefined || this.#link !== link) {
      return;
    }
    const local = this.#snapshot.local;
    this.end();
    if (
      error !== undefined &&
      (local.kind === "starting" || local.kind === "running") &&
      local.threadId !== undefined
    ) {
      this.#set({ kind: "failed", threadId: local.threadId, message: daemonMessage(error) });
    }
  }

  #setPlayback(turn: number, progress: LivePlaybackProgress): void {
    const previous = this.#snapshot.playback?.[turn];
    if (
      previous?.state === progress.state &&
      previous.elapsedMs === progress.elapsedMs &&
      previous.totalMs === progress.totalMs
    ) {
      return;
    }
    const playback: Record<string, LivePlaybackProgress> = { ...this.#snapshot.playback, [turn]: progress };
    const turns = Object.keys(playback);
    if (turns.length > MAX_PLAYBACK_TURNS && turns[0] !== undefined) delete playback[turns[0]];
    this.#snapshot = { ...this.#snapshot, playback };
    this.#emit();
  }

  #setThread(threadId: string, live: LiveThread): void {
    const threads = new Map(this.#snapshot.threads);
    threads.set(threadId, live);
    this.#snapshot = { ...this.#snapshot, threads };
    this.#emit();
    this.#check();
  }

  #set(local: LocalLive): void {
    this.#snapshot = { ...this.#snapshot, local };
    this.#emit();
  }

  #emit(): void {
    for (const listener of [...this.#listeners]) {
      listener();
    }
  }
}
