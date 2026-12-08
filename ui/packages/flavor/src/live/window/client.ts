/**
 * Live voice in the window (UI-180..UI-188): {@link LiveClient} holds this window's one call — the browser half of the
 * plugin's `live.connect` (`media.ts`) — and the live voice of the threads the window shows, as the plugin reports it
 * (`live.state`, then the `live` signal of each change). The window sends `live.stop` when its peer fails or closes,
 * on the end key, on a thread switch and on unload. The plugin's methods are user-host methods (`user.call`).
 */

import { callUser, DRAFT_THREAD, daemonMessage, type OmfpHost, onThreadSignal, SELECTED_THREAD } from "omfp/sdk";
import type { LiveConnected, LiveThread } from "../types.ts";
import { type LiveLink, type LiveMedia, LiveOpenError, type WarmLiveLink } from "./media.ts";
import { LIVE_SIGNAL } from "./names.ts";
import { type Levels, SILENT_SOURCE, type SpectrumSource } from "./spectrum.tsx";
import { text } from "./strings.ts";
import { IDLE, type LiveSupport, type LocalLive, NO_LIVE } from "./vm.ts";

/** The remote voice counts as speaking above this RMS … */
const SPEAKING_LEVEL = 0.015;
/** … and for this long after (UI-184). */
const SPEAKING_HOLD_MS = 350;

/** The window's preparation (UI-1607, UI-1608); null stands for a draft that has no thread yet. */
interface Preparation {
  threadId: string | null;
  preparationId: string;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
  releasePlace(): void;
  ready: Promise<boolean>;
  cancelled: Promise<false>;
  cancel(): void;
  claimed: boolean;
  activating: boolean;
  link?: WarmLiveLink;
}

/** This window's call, the errors the user dismissed and the threads' live voice, by thread. */
export interface LiveSnapshot {
  readonly local: LocalLive;
  readonly dismissed: Readonly<Record<string, string>>;
  readonly threads: ReadonlyMap<string, LiveThread>;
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
  #preparation: Preparation | undefined;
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

  #preparationPlace(): { key: string; threadId: string | null } | undefined {
    const store = this.#host.window;
    const threadId = store.get(SELECTED_THREAD);
    if (threadId !== undefined) return { key: `thread/${threadId}`, threadId };
    const draft = store.get(DRAFT_THREAD);
    return draft === undefined ? undefined : { key: `draft/${draft.workspaceId}`, threadId: null };
  }

  /** At most one try as each place opens. Visibility loss closes it, and revisiting focus alone never renews it. */
  watchPrewarm(
    foreground = () => document.visibilityState === "visible" && document.hasFocus(),
    audioAllowed = () => navigator.userActivation?.hasBeenActive !== false,
  ): () => void {
    const store = this.#host.window;
    let last: string | undefined;
    let attempted = false;
    let queued = false;
    let stopped = false;
    const reconcile = () => {
      if (queued || stopped) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (stopped) return;
        const place = this.#preparationPlace();
        if (place?.key !== last) {
          last = place?.key;
          attempted = false;
        }
        if (!foreground()) {
          this.#discardUnclaimedPreparation();
          return;
        }
        if (attempted || place === undefined || !audioAllowed()) return;
        attempted = true;
        // Prewarming is opportunistic: errors must not block or interrupt the mic's normal path.
        void this.prewarm(place.threadId).catch(() => undefined);
      });
    };
    const stopThread = store.subscribe(SELECTED_THREAD, reconcile);
    const stopDraft = store.subscribe(DRAFT_THREAD, reconcile);
    window.addEventListener("focus", reconcile);
    window.addEventListener("blur", reconcile);
    window.addEventListener("pointerup", reconcile);
    window.addEventListener("keydown", reconcile);
    document.addEventListener("visibilitychange", reconcile);
    reconcile();
    return () => {
      stopped = true;
      stopThread();
      stopDraft();
      window.removeEventListener("focus", reconcile);
      window.removeEventListener("blur", reconcile);
      window.removeEventListener("pointerup", reconcile);
      window.removeEventListener("keydown", reconcile);
      document.removeEventListener("visibilitychange", reconcile);
      this.#discardUnclaimedPreparation();
    };
  }

  async prewarm(threadId: string | null): Promise<boolean> {
    const store = this.#host.window;
    const place = this.#preparationPlace();
    if (place?.threadId !== threadId || this.support() !== "webrtc") return false;
    if (this.#snapshot.local.kind === "starting" || this.#snapshot.local.kind === "running") return false;
    this.#discardUnclaimedPreparation();
    const discard = () => this.#discardPreparation(preparation);
    const changed = () => {
      if (this.#preparationPlace()?.key !== place.key) discard();
    };
    const unsubscribeThread = store.subscribe(SELECTED_THREAD, changed);
    const unsubscribeDraft = store.subscribe(DRAFT_THREAD, changed);
    window.addEventListener("pagehide", discard);
    let released = false;
    const ready = Promise.withResolvers<boolean>();
    const cancelled = Promise.withResolvers<false>();
    const preparation: Preparation = {
      threadId,
      preparationId: crypto.randomUUID(),
      deadline: performance.now() + 120_000,
      timer: setTimeout(discard, 120_000),
      releasePlace() {
        if (released) return;
        released = true;
        unsubscribeThread();
        unsubscribeDraft();
        window.removeEventListener("pagehide", discard);
      },
      ready: ready.promise,
      cancelled: cancelled.promise,
      cancel() {
        ready.resolve(false);
        cancelled.resolve(false);
      },
      claimed: false,
      activating: false,
    };
    this.#preparation = preparation;
    void this.#prepare(preparation).then(ready.resolve, (error: unknown) => {
      ready.reject(error);
      discard();
    });
    return preparation.ready;
  }

  async #prepare(preparation: Preparation): Promise<boolean> {
    const link = await this.#media.prepare((state) => {
      // A warm peer's connected event never opens its audio gate. Failures before activation fall back;
      // after the activation request starts they end the call, which may already exist on the server.
      if (state !== "closed" && state !== "failed") return;
      if (this.#preparation === preparation && !preparation.activating) this.#discardPreparation(preparation);
      else this.#peerState(preparation.link, state);
    });
    if (this.#preparation !== preparation) {
      link.close();
      return false;
    }
    preparation.link = link;
    const { sdpAnswer } = await callUser<Pick<LiveConnected, "sdpAnswer">>(this.#host, "live.prepare", {
      threadId: preparation.threadId,
      preparationId: preparation.preparationId,
      sdpOffer: link.offer,
    });
    if (this.#preparation !== preparation) return false;
    await link.answer(sdpAnswer);
    if (this.#preparation !== preparation) return false;
    await link.waitUntilReady();
    return this.#preparation === preparation;
  }

  #releasePreparation(preparation: Preparation): void {
    this.#preparation = undefined;
    clearTimeout(preparation.timer);
    preparation.releasePlace();
  }

  #discardUnclaimedPreparation(): void {
    const preparation = this.#preparation;
    if (preparation !== undefined && !preparation.claimed) this.#discardPreparation(preparation);
  }

  #discardPreparation(preparation: Preparation): void {
    if (this.#preparation !== preparation) return;
    this.#releasePreparation(preparation);
    preparation.cancel();
    const { threadId, preparationId, link } = preparation;
    if (link !== undefined && this.#link === link) this.#close();
    else link?.close();
    void callUser(this.#host, "live.discard", { threadId, preparationId }).catch(() => undefined);
  }

  #canActivate(preparation: Preparation, link: WarmLiveLink): boolean {
    return this.#preparation === preparation && performance.now() < preparation.deadline && link.readyToActivate();
  }

  /**
   * Starts a call on `target`, a thread or one {@link NewLiveThread} makes: microphone, peer and offer,
   * `live.connect`, then the endpoint's answer. Ends this window's other call first. The microphone opens at
   * once, before anything is awaited: browsers grant it reliably only within the press (Safari); a new thread is made
   * after it (UI-023). A failure shows in the thread's panel (UI-186), or through the new thread's `fail` before the
   * thread exists.
   */
  async start(target: LiveTarget): Promise<void> {
    const support = this.#media.support();
    if (support !== "webrtc") {
      this.#failed(target, text[support]);
      return;
    }
    this.end();
    let starting: LocalLive = { kind: "starting", threadId: typeof target === "string" ? target : undefined };
    this.#set(starting);
    this.#seen = false;
    this.#connected = false;
    this.#speakingUntil = 0;
    // Until the call opens on its thread, showing another thread (a new thread's start: anything but the draft, then
    // the new thread), dropping the draft pressed or leaving the page ends the start at once, the microphone
    // with it.
    const watch = this.#watchShown(() => this.#snapshot.local === starting, target);
    const create = async (draft: NewLiveThread, peer: LiveLink): Promise<string | undefined> => {
      const created = await this.#create(draft, starting, peer, watch.show);
      if (created === undefined || this.#snapshot.local !== starting) return undefined;
      starting = { kind: "starting", threadId: created };
      this.#set(starting);
      return this.#snapshot.local === starting ? created : undefined;
    };
    let link: LiveLink | undefined;
    let threadId: string | undefined;
    try {
      const preparation = this.#preparation;
      if (
        preparation !== undefined &&
        preparation.threadId === (typeof target === "string" ? target : null) &&
        performance.now() < preparation.deadline &&
        preparation.link !== undefined
      ) {
        // Transfer place watching to the start, but keep the same preparation and its expiry while it connects.
        preparation.claimed = true;
        preparation.releasePlace();
        const warm = preparation.link;
        this.#link = warm;
        let activated = false;
        try {
          // Attach within the press, even if the answer or the peer's ready event has not arrived.
          const attached = Promise.all([warm.attach(), preparation.ready]).then(([, ready]) => ready);
          const ready = await Promise.race([attached, preparation.cancelled]);
          if (this.#snapshot.local !== starting) return;
          if (!ready || !this.#canActivate(preparation, warm)) throw new Error("preparation not ready");
          threadId = typeof target === "string" ? target : await create(target, warm);
          if (threadId === undefined || this.#snapshot.local !== starting) return;
          if (!this.#canActivate(preparation, warm)) throw new Error("preparation expired during start");
          // Once activation is sent, the daemon checks expiry and owns the transfer to a normal call.
          clearTimeout(preparation.timer);
          preparation.activating = true;
          this.#open(threadId, warm);
          const { context } = await callUser<Pick<LiveConnected, "context">>(this.#host, "live.activate", {
            threadId,
            preparationId: preparation.preparationId,
          });
          if (this.#snapshot.local !== starting) return;
          this.#releasePreparation(preparation);
          activated = true;
          warm.context(context);
          this.#connected = true;
          warm.ready();
          this.#set({ kind: "running", threadId, connected: true, speaking: false, muted: false });
          this.#check();
          return;
        } catch (error) {
          if (this.#snapshot.local !== starting) return;
          if (this.#link === warm) this.#close();
          if (activated) await callUser(this.#host, "live.stop", { threadId }).catch(() => undefined);
          if (this.#snapshot.local !== starting) return;
          if (error instanceof LiveOpenError && error.stage === "microphone") {
            this.#failed(threadId ?? target, text.microphone(daemonMessage(error)));
            return;
          }
        } finally {
          this.#discardPreparation(preparation);
        }
      } else {
        this.#discardUnclaimedPreparation();
      }
      try {
        link = await this.#media.open((state) => this.#peerState(link, state));
      } catch (error) {
        if (this.#snapshot.local === starting) {
          const stage = error instanceof LiveOpenError ? error.stage : "peer";
          this.#failed(threadId ?? target, text[stage](daemonMessage(error)));
        }
        return;
      }
      if (this.#snapshot.local !== starting) {
        link.close();
        return;
      }
      threadId ??= typeof target === "string" ? target : await create(target, link);
    } finally {
      watch.stop();
    }
    if (threadId !== undefined && this.#snapshot.local === starting) {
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
    if (this.#snapshot.local === starting && threadId !== undefined) return threadId;
    if (this.#link === link) {
      this.#close();
    }
    if (this.#snapshot.local === starting) {
      this.#set(IDLE);
    }
    return undefined;
  }

  /**
   * Ends the pending start when the window leaves the page or shows another thread than now (the draft: none) or
   * than the one `show` names; for a new thread, also once `target.shown()` is false when the draft changes (the draft
   * pressed replaced or dismissed), until `show` (the thread exists, its draft is done). Until `stop`.
   */
  #watchShown(stillStarting: () => boolean, target: LiveTarget): { show(threadId: string): void; stop(): void } {
    const store = this.#host.window;
    let shown = store.get(SELECTED_THREAD);
    const end = () => {
      if (stillStarting()) {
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

  /** The peer's call on `threadId`: `live.connect` with `link`'s offer, then the endpoint's answer. */
  async #connect(threadId: string, link: LiveLink): Promise<void> {
    this.#open(threadId, link);
    let connected: LiveConnected;
    try {
      connected = await callUser<LiveConnected>(this.#host, "live.connect", { threadId, sdpOffer: link.offer });
    } catch (error) {
      if (this.#link === link) {
        this.#close();
        this.#set({ kind: "failed", threadId, message: daemonMessage(error) });
      }
      return;
    }
    if (this.#link !== link) {
      return;
    }
    try {
      await link.answer(connected.sdpAnswer);
      link.context(connected.context);
    } catch (error) {
      if (this.#link === link) {
        this.#stop(threadId);
        this.#close();
        this.#set({ kind: "failed", threadId, message: text.peer(daemonMessage(error)) });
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
    // A call still starting may reach the endpoint yet. Before warm activation only the exact preparation exists.
    const preparation = this.#preparation;
    const waiting = preparation?.claimed && !preparation.activating;
    this.#close();
    this.#set(IDLE);
    if (!waiting && local.threadId !== undefined) {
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
    this.#discardUnclaimedPreparation();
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
    for (const release of this.#release) {
      release();
    }
    this.#release = [];
    const preparation = this.#preparation;
    if (preparation?.claimed && preparation.link === link) this.#discardPreparation(preparation);
    else link?.close();
  }

  #stop(threadId: string): void {
    callUser(this.#host, "live.stop", { threadId }).catch((error: unknown) => {
      // Shown unless a new call started meanwhile.
      if (this.#snapshot.local.kind === "idle") {
        this.#set({ kind: "failed", threadId, message: text.stopFailed(daemonMessage(error)) });
      }
    });
  }

  /** Closes the call once the thread's live voice shows it ended (its end, another owner). */
  #check(): void {
    const local = this.#snapshot.local;
    if (local.kind !== "running") {
      return;
    }
    const session = this.thread(local.threadId).session;
    const connection = this.#host.frames.getSnapshot().connection;
    const own = connection.kind === "connected" ? connection.hello.connection : undefined;
    if (session !== null && session.owner.window === own) {
      this.#seen = true;
    } else if (this.#seen) {
      this.#close();
      this.#set(IDLE);
    }
  }

  #peerState(link: LiveLink | undefined, state: RTCPeerConnectionState): void {
    if (link === undefined || this.#link !== link) {
      return;
    }
    if (state === "failed" || state === "closed") {
      // The plugin cannot see the peer: tell it the call is gone.
      this.end();
    } else if (state === "connected") {
      if (!this.#connected) {
        link.ready();
      }
      this.#connected = true;
      const local = this.#snapshot.local;
      if (local.kind === "running" && !local.connected) {
        this.#set({ ...local, connected: true });
      }
    }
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
