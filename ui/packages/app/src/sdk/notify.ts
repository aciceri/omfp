/**
 * Notices (UI-096, UI-192, UI-194, UI-215): how the window tells the user something — a thread that starts needing the
 * user, fails or finishes a turn, and the notifications of agents (`agents.notify`), widgets (`useNotify`), init files
 * and scripts. Widgets and init files send theirs through the daemon (`notify.send`, {@link sendNotify}, UI-1017),
 * which shows it in the user's focused window (else the most recently focused one) and pushes it to the user's phones
 * while no window has the focus; a window that cannot reach the daemon shows it itself.
 * {@link Notices.notify} hands each notice to the route the frame attached: a system notification while the window has
 * no focus, else a notice in the mode line (`NOTICES`), never about the thread the user is on unless asked (`onThread`).
 * Notices in the mode line expire after {@link NOTICE_MS}; visiting their thread clears them; a newer one with the
 * same tag replaces them. Opening one selects its thread, else goes to its `url` ({@link Notices.go}, UI-1019). The
 * window keeps its last {@link MESSAGES_KEPT} notices and toasts with their time ({@link MESSAGES}, UI-521), which
 * `:messages` lists.
 */

import type { Urgency } from "@omfp/protocol";
import { useCallback } from "react";
import { viewAppMode, viewAppPath } from "../../index-html.ts";
import { type OmfpHost, useHost } from "./host.tsx";
import { type WindowStore, windowKey } from "./window-store.ts";

/** A thread awaiting the user, a failed thread, a finished turn, or anything a widget says. */
export type NoticeTone = "attention" | "failed" | "finished" | "info";

/** What the window shows as a notice. */
export interface NoticeRequest {
  /** What it is about, e.g. a thread title. */
  readonly title: string;
  /** What happened. */
  readonly body: string;
  /** The thread it is about: opening the notice selects it, visiting it clears the notice. */
  readonly threadId?: string;
  /** Where opening the notice goes, without a thread: a path of the UI, e.g. `/app/Home/messages`. */
  readonly url?: string;
  /** A newer notice with the same tag replaces this one. */
  readonly tag?: string;
}

/** What a widget or an init file passes to `notify` (`notify.send`'s params). */
export interface NotifyRequest extends NoticeRequest {
  /** `high`: the user's phones get it even while an omfp window has the focus. */
  readonly urgency?: Urgency;
}

export interface Notice extends NoticeRequest {
  /** Unique in this window. */
  readonly id: number;
  readonly tone: NoticeTone;
  /** Shown even while the user is on its thread with focus: the thread's agent asked for it (UI-215). */
  readonly onThread?: boolean | undefined;
}

/** How the frame passes a notice on. */
export interface NoticeOptions {
  /** Show it even while the user is on its thread with focus (UI-215). */
  readonly onThread?: boolean | undefined;
}

/** The notices shown in this window's mode line, oldest first. */
export const NOTICES = windowKey<readonly Notice[]>("notices", []);

/** How long a notice stays in the mode line. */
export const NOTICE_MS = 8000;

/** What a line of the window's messages was: a notice's tone, or a success or error toast's. */
export type MessageTone = NoticeTone | "success" | "error";

/** A notice or a toast the window showed, with when (UI-521). */
export interface Message {
  /** Unique in this window. */
  readonly id: number;
  readonly tone: MessageTone;
  /** What it is about (a notice's title); toasts have none. */
  readonly title?: string;
  readonly text: string;
  /** When it showed, in milliseconds since the epoch. */
  readonly at: number;
}

/** This window's messages, oldest first: the notices and toasts it showed, the last {@link MESSAGES_KEPT}. */
export const MESSAGES = windowKey<readonly Message[]>("messages", []);

/** How many messages the window keeps. */
export const MESSAGES_KEPT = 100;

/** Where a notice goes; the frame attaches one (`frame/notifier.tsx`). */
export type NoticeRoute = (notice: Notice) => void;

/** The timers of notices and the clock of messages. */
export interface NoticeTimers {
  setTimeout(run: () => void, ms: number): void;
  now(): number;
}

const globalTimers: NoticeTimers = {
  setTimeout: (run, ms) => {
    globalThis.setTimeout(run, ms);
  },
  now: () => Date.now(),
};

/** Loads a notice's `url` in the window; nothing when the window is on that path already (UI-1019). */
export type Navigate = (url: string) => void;

/** Whether the path differs (a trailing slash aside), or the same view opens in or out of standalone mode. */
export function leadsElsewhere(url: string, here: string): boolean {
  const path = (address: URL) => address.pathname.replace(/(.)\/+$/, "$1");
  const target = new URL(url, here);
  const current = new URL(here);
  return (
    path(target) !== path(current) ||
    (viewAppPath(current.pathname) !== undefined &&
      (viewAppMode(target.searchParams) === "standalone") !== (viewAppMode(current.searchParams) === "standalone"))
  );
}

const goToPage: Navigate = (url) => {
  if (leadsElsewhere(url, window.location.href)) {
    window.location.assign(url);
  }
};

export class Notices {
  readonly #window: WindowStore;
  readonly #timers: NoticeTimers;
  readonly #navigate: Navigate;
  #route: NoticeRoute | undefined;
  #next = 1;
  #nextMessage = 1;

  constructor(window: WindowStore, timers: NoticeTimers = globalTimers, navigate: Navigate = goToPage) {
    this.#window = window;
    this.#timers = timers;
    this.#navigate = navigate;
  }

  /** Routes notices (one route at a time); returns the detach. Without a route, notices go to the mode line. */
  route(route: NoticeRoute): () => void {
    this.#route = route;
    return () => {
      if (this.#route === route) {
        this.#route = undefined;
      }
    };
  }

  /** The window's entry point: the frame's thread events, the notifications the daemon sends this window (agents',
   * widgets', init files', scripts') and those it could not send all come here. */
  notify(request: NoticeRequest, tone: NoticeTone = "info", options: NoticeOptions = {}): void {
    const notice: Notice = { ...request, id: this.#next++, tone, ...(options.onThread === true && { onThread: true }) };
    if (this.#route === undefined) {
      this.show(notice);
    } else {
      this.#route(notice);
    }
  }

  /**
   * Puts a notice in the mode line until it expires, is opened, its thread is visited or a notice with its tag
   * follows; the messages keep it.
   */
  show(notice: Notice): void {
    this.#window.set(NOTICES, (notices) => [
      ...(notice.tag === undefined ? notices : notices.filter((shown) => shown.tag !== notice.tag)),
      notice,
    ]);
    this.remember(notice.tone, notice.body, notice.title);
    this.#timers.setTimeout(() => this.dismiss(notice.id), NOTICE_MS);
  }

  /** Goes to a notice's `url` (UI-1019): another page of the UI loads in the window; its own path, nothing. */
  go(url: string): void {
    this.#navigate(url);
  }

  /** Adds a line to the window's messages (UI-521), dropping the oldest beyond {@link MESSAGES_KEPT}. */
  remember(tone: MessageTone, text: string, title?: string): void {
    const message: Message = {
      id: this.#nextMessage++,
      tone,
      ...(title === undefined ? {} : { title }),
      text,
      at: this.#timers.now(),
    };
    this.#window.set(MESSAGES, (messages) => [...messages, message].slice(-MESSAGES_KEPT));
  }

  dismiss(id: number): void {
    this.#window.set(NOTICES, (notices) =>
      notices.some((notice) => notice.id === id) ? notices.filter((notice) => notice.id !== id) : notices,
    );
  }

  /** Clears the notices about a thread (the user is on it). */
  clearThread(threadId: string): void {
    this.#window.set(NOTICES, (notices) =>
      notices.some((notice) => notice.threadId === threadId)
        ? notices.filter((notice) => notice.threadId !== threadId)
        : notices,
    );
  }
}

/**
 * Sends a widget's or an init file's notification through the daemon (`notify.send`, UI-1017): the user's focused
 * window (else the most recently focused one) shows it, and the user's phones get it while no window has the focus.
 * A window that is not connected, or whose call fails, shows it itself instead, as a notice of its own.
 */
export function sendNotify(host: Pick<OmfpHost, "client" | "frames" | "notices">, request: NotifyRequest): void {
  const { title, body, threadId, url, tag, urgency } = request;
  const notice: NoticeRequest = {
    title,
    body,
    ...(threadId === undefined ? {} : { threadId }),
    ...(url === undefined ? {} : { url }),
    ...(tag === undefined ? {} : { tag }),
  };
  // A call made while disconnected would wait for the next connection: the user is told now, here.
  if (host.frames.getSnapshot().connection.kind !== "connected") {
    host.notices.notify(notice);
    return;
  }
  host.client
    .call("notify.send", { ...notice, ...(urgency === undefined ? {} : { urgency }) })
    .catch(() => host.notices.notify(notice));
}

/** `notify({ title, body, threadId?, url?, tag?, urgency? })`: {@link sendNotify} (UI-194, UI-1017). */
export function useNotify(): (request: NotifyRequest) => void {
  const host = useHost();
  return useCallback((request: NotifyRequest) => sendNotify(host, request), [host]);
}
