/**
 * What the daemon's tray icon shows (DMN-128..130, UI-217..219): the thread index's status, the icon, the menu and the
 * command line of a new window. The shell's tray (`shell/tray.ts`) draws it with Electron's `Tray`.
 */

/** What the tray reads of a thread in the daemon's index (`ThreadSummary` of the protocol). */
export interface TrayThread {
  id: string;
  /** `""` until the first message. */
  title: string;
  needsAttention: boolean;
  /** Idle with nothing queued or pending. */
  settled: boolean;
  process: { state: string };
  archivedAt?: number | null;
  updatedAt: number;
}

/** A thread waiting for the user. */
export interface NeedsYou {
  id: string;
  title: string;
}

/** What the tray shows of the thread index (UI-217). */
export interface TrayStatus {
  threads: number;
  running: number;
  /** Newest first. */
  needYou: NeedsYou[];
}

/** The tray icon (UI-219). */
export type TrayIcon = "idle" | "running" | "attention";

/** The status of `threads` as the left column counts them (UI-020): attention first, then a working process. */
export function trayStatus(threads: readonly TrayThread[]): TrayStatus {
  const live = threads.filter((thread) => thread.archivedAt === undefined || thread.archivedAt === null);
  return {
    threads: live.length,
    running: live.filter(
      (thread) =>
        !thread.needsAttention &&
        (thread.process.state === "starting" || (thread.process.state === "running" && !thread.settled)),
    ).length,
    needYou: live
      .filter((thread) => thread.needsAttention)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ id, title }) => ({ id, title })),
  };
}

/** The icon: a thread waiting for the user wins over a working one. */
export function trayIcon(status: TrayStatus): TrayIcon {
  if (status.needYou.length > 0) return "attention";
  return status.running > 0 ? "running" : "idle";
}

/** The menu's status line and the tooltip: `N threads · N running · N need you`. */
export function traySummary(status: TrayStatus): string {
  const threads = status.threads === 1 ? "1 thread" : `${status.threads} threads`;
  const needYou = status.needYou.length === 1 ? "1 needs you" : `${status.needYou.length} need you`;
  return `${threads} · ${status.running} running · ${needYou}`;
}

/** `Quit daemon (stops N running threads)`, or `Quit daemon` when nothing is busy (DMN-130). */
export function quitLabel(status: TrayStatus): string {
  const busy = status.running + status.needYou.length;
  if (busy === 0) return "Quit daemon";
  return busy === 1 ? "Quit daemon (stops 1 running thread)" : `Quit daemon (stops ${busy} running threads)`;
}

/** What a menu entry does. */
export type TrayAction =
  | { kind: "new-window" }
  | { kind: "open-in-browser" }
  | { kind: "open-thread"; thread: string }
  | { kind: "quit" };

/** One menu entry: a separator, a disabled line, or an action. */
export type TrayMenuItem = { separator: true } | { separator: false; label: string; action: TrayAction | undefined };

/** Longer thread titles are cut with an ellipsis. */
const TITLE_CHARS = 60;

/** A thread title as a menu label: `New thread` before the first message, cut to {@link TITLE_CHARS}. */
export function menuLabel(title: string): string {
  const trimmed = title.trim() || "New thread";
  const chars = [...trimmed];
  return chars.length > TITLE_CHARS ? `${chars.slice(0, TITLE_CHARS).join("")}…` : trimmed;
}

/** The tray menu (UI-218). */
export function trayMenu(status: TrayStatus): TrayMenuItem[] {
  const item = (label: string, action?: TrayAction): TrayMenuItem => ({ separator: false, label, action });
  return [
    item("New window", { kind: "new-window" }),
    item("Open in browser", { kind: "open-in-browser" }),
    { separator: true },
    item(traySummary(status)),
    ...status.needYou.map((thread) => item(`◆ ${menuLabel(thread.title)}`, { kind: "open-thread", thread: thread.id })),
    { separator: true },
    item(quitLabel(status), { kind: "quit" }),
  ];
}

/** The `omfp desktop` arguments of a new window on the daemon of `dataDir` at `address` (UI-218). */
export function windowCommand(dataDir: string, address: string, thread?: string): string[] {
  const line = ["desktop", "--data-dir", dataDir];
  if (thread !== undefined) line.push("--thread", thread);
  return [...line, "--", "--listen", address];
}

/** Applies an `index` topic event to `threads` (DMN-129); `undefined` when it is about something else. */
export function applyIndexEvent(threads: TrayThread[], event: unknown): TrayThread[] | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const kind = Reflect.get(event, "kind");
  if (kind === "thread_upserted") {
    const thread = Reflect.get(event, "thread") as TrayThread;
    const known = threads.findIndex((candidate) => candidate.id === thread.id);
    return known < 0 ? [...threads, thread] : threads.map((candidate, at) => (at === known ? thread : candidate));
  }
  if (kind === "thread_removed") {
    const id = Reflect.get(event, "threadId");
    return threads.filter((thread) => thread.id !== id);
  }
  return undefined;
}
