/**
 * The host every widget runs in: the protocol client, the per-frame model snapshots, window-local state, the command
 * registry, the live region and the widget modules. The frame creates one per window and provides it with {@link OmfpProvider}; widgets
 * reach it only through the hooks of `./hooks.ts`.
 */

import type { CallMethod } from "@omfp/client";
import {
  INDEX_TOPIC,
  type ParamsOf,
  parseTopic,
  type ResultOf,
  type Topic,
  type TransientFrame,
  type WindowRequestFrame,
} from "@omfp/protocol";
import { createContext, type ReactNode, useContext } from "react";
import { strings } from "../strings/index.ts";
import { type AppRoute, appPath } from "../vm/launch.ts";
import { CommandRegistry } from "./commands.ts";
import { ComposerParts } from "./composer-parts.ts";
import { ContextMenus } from "./context-menu.ts";
import { type FilePoll, intervalPoll } from "./file-poll.ts";
import { FileViewers } from "./file-viewers.ts";
import { type FrameScheduler, FrameStore, type ModelSource, type Snapshot } from "./frame-store.ts";
import { InitFiles } from "./init.ts";
import { LaunchCache } from "./launch-cache.ts";
import { browserImporter, type Importer, WidgetModules } from "./modules.ts";
import { type Navigate, Notices, type NoticeTimers } from "./notify.ts";
import { type ReportTimers, WidgetReporter } from "./reports.ts";
import { ResultCache } from "./results.ts";
import { type KeyValueStorage, WindowStore } from "./window-store.ts";

/** What the SDK needs from `@omfp/client`'s `Client` (tests pass a fake over a real `Model`). */
export interface SdkClient extends ModelSource {
  call<M extends CallMethod>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>>;
  /** Follows `topic`; a no-op while it is followed, unless its subscription failed (then it is retried). */
  subscribe(topic: Topic): void;
  unsubscribe(topic: Topic): void;
  /** Whether followed thread `topic` watches its thread (PRT-222), on its live subscription (PRT-223). */
  watch(topic: Topic, watch: boolean): void;
  /** Transient frames of followed topics (PRT-054) until the returned function is called. */
  onTransient(listener: (frame: TransientFrame) => void): () => void;
  /** The daemon's requests to this window (PRT-124) until the returned function is called. */
  onWindowRequest(listener: (frame: WindowRequestFrame) => void): () => void;
}

/** How many threads stay followed after no widget shows them any more, without `[ui] recent_threads` (UI-335, UI-996). */
export const DEFAULT_RECENT_THREADS = 20;

/** Topics followed while at least one widget needs them. A `thread/<id>` topic stays followed after its last release,
 * among the most recently released ones (`[ui] recent_threads`, default {@link DEFAULT_RECENT_THREADS}; `"all"`: every
 * one, until the window closes), so showing
 * that thread again needs no new snapshot: its state is already in the model and kept live (UI-335). A kept thread is
 * not watched (UI-997): its omp may stop when idle, and it is watched again once a widget shows it. A kept thread gone
 * from the index (deleted) is released. Any other topic goes in a microtask after its last release, unless retained
 * again by then: a tab or view hidden while another one following the same topic shows (one React commit cleans up
 * the hidden one's effects, then runs the shown one's) leaves it followed, its state in the model. */
export class TopicRefs {
  readonly #client: SdkClient;
  readonly #counts = new Map<Topic, number>();
  /** Released thread topics still followed, oldest first. */
  readonly #recent = new Set<Topic>();
  /** Released topics of other kinds, unsubscribed in a microtask unless retained again. */
  readonly #released = new Set<Topic>();
  /** How many released threads stay followed (UI-996); infinite for `"all"`. */
  #limit = DEFAULT_RECENT_THREADS;

  constructor(client: SdkClient, frames: FrameStore) {
    this.#client = client;
    frames.subscribe(() => this.#onFrame(frames.getSnapshot()));
  }

  /** Follows `topic` until the returned function is called (as many times as it was retained). */
  retain(topic: Topic): () => void {
    const count = this.#counts.get(topic) ?? 0;
    this.#counts.set(topic, count + 1);
    if (count === 0) {
      if (this.#recent.delete(topic)) {
        // Shown again: watched on the same subscription (UI-997).
        this.#client.watch(topic, true);
      }
      this.#released.delete(topic);
      // A no-op for a kept topic, unless its subscription failed: then it is retried.
      this.#client.subscribe(topic);
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const left = (this.#counts.get(topic) ?? 1) - 1;
      if (left === 0) {
        this.#counts.delete(topic);
        this.#keep(topic);
      } else {
        this.#counts.set(topic, left);
      }
    };
  }

  /** Keeps a released thread topic followed but unwatched (the oldest kept ones go over the bound); unsubscribes
   * anything else in a microtask, unless it is retained again by then. */
  #keep(topic: Topic): void {
    if (parseTopic(topic)?.kind !== "thread") {
      this.#released.add(topic);
      queueMicrotask(() => {
        if (this.#released.delete(topic)) {
          this.#client.unsubscribe(topic);
        }
      });
      return;
    }
    this.#recent.add(topic);
    this.#trim();
    if (this.#recent.has(topic)) {
      this.#client.watch(topic, false);
    }
  }

  /** Releases the oldest kept threads over the bound. */
  #trim(): void {
    for (const oldest of this.#recent) {
      if (this.#recent.size <= this.#limit) {
        break;
      }
      this.#recent.delete(oldest);
      this.#client.unsubscribe(oldest);
    }
  }

  /** Follows the bound of the settings, and releases the kept threads the live index no longer lists. */
  #onFrame(snapshot: Snapshot): void {
    if (!snapshot.dirty.index) {
      return;
    }
    const bound = snapshot.index.settings.ui.recentThreads ?? DEFAULT_RECENT_THREADS;
    this.#limit = bound === "all" ? Number.POSITIVE_INFINITY : bound;
    this.#trim();
    if (this.#recent.size === 0) {
      return;
    }
    const index = snapshot.topics.find((state) => state.topic === INDEX_TOPIC);
    if (index?.sync.kind !== "live") {
      return;
    }
    for (const topic of this.#recent) {
      const parsed = parseTopic(topic);
      if (parsed?.kind === "thread" && !snapshot.index.threads.has(parsed.id)) {
        this.#recent.delete(topic);
        this.#client.unsubscribe(topic);
      }
    }
  }
}

/** The latest message with a counter, so repeating a message is announced again. */
export interface Announcement {
  readonly message: string;
  readonly count: number;
}

/** Polite announcements for screen readers (UI-092), rendered by the frame's live region. */
export class Announcer {
  #latest: Announcement = { message: "", count: 0 };
  readonly #listeners = new Set<() => void>();

  readonly getSnapshot = (): Announcement => this.#latest;

  announce(message: string): void {
    this.#latest = { message, count: this.#latest.count + 1 };
    for (const listener of [...this.#listeners]) {
      listener();
    }
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
}

export interface OmfpHost {
  /** Peer IDs are meaningful only on this client, not in local browser routes. */
  readonly peer: boolean;
  readonly client: SdkClient;
  readonly browserStartup: boolean;
  readonly launchCache: LaunchCache | undefined;
  readonly frames: FrameStore;
  readonly topics: TopicRefs;
  readonly window: WindowStore;
  readonly commands: CommandRegistry;
  /** The items init files and widgets add to the context menus (UI-319). */
  readonly contextMenus: ContextMenus;
  readonly announcer: Announcer;
  /** Workspace and user widget modules, imported once per URL (UI-105). */
  readonly modules: WidgetModules;
  /** This window's widget reports to the daemon (AGT-026). */
  readonly reports: WidgetReporter;
  /** How open files are checked for changes (`useFile`, UI-110). */
  readonly filePoll: FilePoll;
  /** Renderers window modules contribute to read-only text files. */
  readonly fileViewers: FileViewers;
  /** What window modules add to the chat composer (`omfp.composer`): panels, buttons (the flavor's live voice). */
  readonly composer: ComposerParts;
  /** Notices to the user: the mode line or a system notification (UI-192, UI-194). */
  readonly notices: Notices;
  /** The user's and the current workspace's init files (UI-260..UI-263). */
  readonly init: InitFiles;
  /** The data hooks' last results, shown again while a widget mounted again refreshes them (UI-392). */
  readonly results: ResultCache;
}

export interface HostOptions {
  /** Reuse an imported workspace's in-memory drafts when its connection is reopened (UI-1727). */
  readonly peerWindow?: WindowStore;
  /** Default: `requestAnimationFrame`. */
  readonly schedule?: FrameScheduler;
  /** Where persisted window state lives; default: none (tests), the frame passes `localStorage`. */
  readonly storage?: KeyValueStorage;
  /** The standalone destination in a native window, which has no browser startup cache. */
  readonly standaloneApp?: AppRoute;
  /** Browser-only startup layout hints and online prompt guard. Apps have their own launch cache. */
  readonly browserStartup?: {
    readonly app?: AppRoute;
    /** Stops an old window from rewriting cached hints after another window changes the login. */
    readonly storage?: KeyValueStorage;
  };
  /** How widget modules and init files are imported; default: the browser's `import()` (tests pass a fake). */
  readonly importer?: Importer;
  /** How widget reports are batched; default: the global timers. */
  readonly reportTimers?: ReportTimers;
  /** When mode-line notices expire; default: the global timers. */
  readonly noticeTimers?: NoticeTimers;
  /** How open files are checked for changes; default: every 2 s (tests pass a manual one). */
  readonly filePoll?: FilePoll;
  /** How opening a notice goes to its `url` (UI-1019); default: `location.assign`, unless the window is on its path. */
  readonly navigate?: Navigate;
}

/** A host over `client`; call `host.frames.start()` to follow the model. */
export function createHost(client: SdkClient, options: HostOptions = {}): OmfpHost {
  const frames = new FrameStore(client, options.schedule);
  const topics = new TopicRefs(client, frames);
  const storage = options.storage;
  // A standalone app also owns its open files and hidden tabs, so it cannot change the normal UI's tab strip.
  const route = options.browserStartup?.app ?? options.standaloneApp;
  const appKey = route === undefined ? undefined : appPath(route, "");
  const scope = (key: string) =>
    appKey !== undefined &&
    (key === "omfp.viewChoices" ||
      key === "omfp.tabChoices" ||
      (route?.standalone === true && (key === "omfp.hiddenTabs" || key === "omfp.openFiles")))
      ? `${key}:${appKey}`
      : key;
  const window =
    options.peerWindow ??
    new WindowStore(
      storage !== undefined && route !== undefined
        ? { getItem: (key) => storage.getItem(scope(key)), setItem: (key, value) => storage.setItem(scope(key), value) }
        : storage,
    );
  const cacheStorage = options.browserStartup?.storage ?? storage;
  const importer = options.importer ?? browserImporter;
  const host: OmfpHost = {
    peer: options.peerWindow !== undefined,
    client,
    browserStartup: options.browserStartup !== undefined,
    launchCache:
      cacheStorage === undefined || options.browserStartup === undefined
        ? undefined
        : new LaunchCache(cacheStorage, options.browserStartup.app),
    frames,
    topics,
    window,
    commands: new CommandRegistry(),
    contextMenus: new ContextMenus(),
    announcer: new Announcer(),
    modules: new WidgetModules(importer, strings.widgets.noDefaultExport),
    reports: new WidgetReporter({ report: (params) => client.call("widgets.report", params) }, options.reportTimers),
    filePoll: options.filePoll ?? intervalPoll,
    fileViewers: new FileViewers(),
    composer: new ComposerParts(),
    notices: new Notices(window, options.noticeTimers, options.navigate),
    init: new InitFiles(() => host, importer),
    results: new ResultCache(),
  };
  return host;
}

const HostContext = createContext<OmfpHost | undefined>(undefined);

export function OmfpProvider({ host, children }: { host: OmfpHost; children: ReactNode }): ReactNode {
  return <HostContext value={host}>{children}</HostContext>;
}

/** The window's host; throws outside {@link OmfpProvider}. */
export function useHost(): OmfpHost {
  const host = useContext(HostContext);
  if (host === undefined) {
    throw new Error("useHost outside <OmfpProvider>");
  }
  return host;
}
