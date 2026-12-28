/** Window state slots shared by several widgets and the frame. Widget-private slots live next to their widget. */

import type { ImageContent } from "@omfp/core";
import type { DefaultSelection, HarnessOption, InboxEntry, RunInfo } from "@omfp/protocol";
import type { Binding } from "../keymap/keymap.ts";
import { type DraftPin, decodeDraftPin, decodeModelChoices, type ModelChoice } from "../vm/header.ts";
import { decodeHiddenTabs, type HiddenTabs, NO_HIDDEN_TABS } from "../vm/hidden-tabs.ts";
import { decodeTabChoices, NO_TAB_CHOICES, type TabChoices } from "../vm/tab-choices.ts";
import { decodeViewChoices, NO_VIEW_CHOICES, type ViewChoices } from "../vm/view-choices.ts";
import { type WindowKey, type WindowStore, windowKey } from "./window-store.ts";

/** The thread this window shows; `undefined` for none. */
export const SELECTED_THREAD = windowKey<string | undefined>("selectedThread", undefined);

/** A view app opened straight on a workspace, with no selected thread or draft (UI-1703). */
export const WORKSPACE_APP = windowKey<{ readonly viewId: string; readonly workspaceId?: string } | undefined>(
  "workspaceApp",
  undefined,
);

/** The window frame's layout (UI-200): `wide`, `narrow` (the left column as a strip) or `mobile` (one area at a time,
 * UI-204). */
export type FrameLayout = "wide" | "narrow" | "mobile";

/** The frame's layout, set by the frame; a phone's chat header gives its place to the mode line (UI-419). */
export const FRAME_LAYOUT = windowKey<FrameLayout>("frameLayout", "wide");

/** Effective key bindings installed by the frame (UI-095, UI-148, UI-1987); `undefined` outside a frame. */
export const KEYMAP_BINDINGS = windowKey<readonly Binding[] | undefined>("keymapBindings", undefined);

/** A large paste kept as a chip (UI-357): its number in the draft and its text. */
export interface Paste {
  readonly id: number;
  readonly text: string;
}

/** An attached file that is no image, uploaded to the daemon's machine (UI-2092): its name, size in bytes and the
 * absolute path an agent reads it from. */
export interface AttachedFile {
  readonly name: string;
  readonly path: string;
  readonly size: number;
}

/** A composer draft: text, pasted or dropped images (UI-060, UI-064), large pastes, each standing in `text` as
 * its placeholder token (UI-357), and the other files attached (UI-2092). */
export interface Draft {
  readonly text: string;
  readonly images: readonly ImageContent[];
  readonly pastes: readonly Paste[];
  readonly files?: readonly AttachedFile[];
}

export const EMPTY_DRAFT: Draft = { text: "", images: [], pastes: [] };

/** The draft of one thread, kept across thread switches and reconnects (UI-064); dropped when the thread is archived
 * or deleted (UI-026). */
export function draftKey(threadId: string): WindowKey<Draft> {
  let key = DRAFT_KEYS.get(threadId);
  if (key === undefined) {
    key = windowKey<Draft>(`draft/${threadId}`, EMPTY_DRAFT);
    DRAFT_KEYS.set(threadId, key);
  }
  return key;
}

/** One key object per thread, so hooks see a stable key. */
const DRAFT_KEYS = new Map<string, WindowKey<Draft>>();

/** Manual colour scheme override (UI-091), per window; `system` follows `prefers-color-scheme`. Density is a daemon
 * setting (`useSettings`, UI-097). */
export type ColorScheme = "system" | "light" | "dark";

export const COLOR_SCHEME = windowKey<ColorScheme>("colorScheme", "system", (stored) =>
  stored === "light" || stored === "dark" || stored === "system" ? stored : undefined,
);

/** Distraction-free Zen layout overlay (UI-1986), persisted per window in `localStorage`; off by default. */
export const ZEN_MODE = windowKey<boolean>("zen", false, (stored) =>
  typeof stored === "boolean" ? stored : undefined,
);

/** Whether the chat shows each call's input and output and the thinking, not squares (UI-2132), persisted per window in
 * `localStorage`; off by default. */
export const SHOW_IO = windowKey<boolean>("showIo", false, (stored) =>
  typeof stored === "boolean" ? stored : undefined,
);

/**
 * The views this window chose (UI-302, UI-367): per thread the view last shown with it, and the view chosen on the
 * draft thread. Kept in `localStorage`, so a reload (and the next window) shows each thread with its view; read it with
 * `useActiveView`, change it with `chooseView`. The window-wide choice of earlier versions (`omfp.activeView`) and the
 * per-workspace one are not carried over.
 */
export const VIEW_CHOICES = windowKey<ViewChoices>("viewChoices", NO_VIEW_CHOICES, decodeViewChoices);

/**
 * The tab this window selected in each `tabs` container (UI-372): per thread (the draft thread's per workspace), per
 * view and per container, the `main` slot's file and widget tabs included. Kept in `localStorage` like
 * {@link VIEW_CHOICES}; read and change it through `useChosenTab`, `selectOpenedTab` and `closeOpened`.
 */
export const TAB_CHOICES = windowKey<TabChoices>("tabChoices", NO_TAB_CHOICES, decodeTabChoices);

/**
 * The tabs the init files declare that this window closed (UI-1130), per workspace and view: hidden here only, every
 * other window keeps them. Kept in `localStorage` like {@link TAB_CHOICES}; `:tabs-restore`, the tab bar's restore
 * button, `:view-reset`, a reveal or a `windows.run` of one of their widgets' commands show them again (UI-1131,
 * UI-1132).
 */
export const HIDDEN_TABS = windowKey<HiddenTabs>("hiddenTabs", NO_HIDDEN_TABS, decodeHiddenTabs);

/** The view the frame renders now and the thread (none: the draft thread) and workspace it renders it for (UI-372);
 * not `ready` while it is the built-in view standing in until the workspace's views arrive. */
export interface ShownView {
  readonly threadId: string | undefined;
  readonly workspaceId: string | undefined;
  readonly viewId: string;
  readonly ready: boolean;
  /** The widget references of its layout, each once, its tabs not selected and hidden included (UI-1132). */
  readonly widgets?: readonly string[];
}

/** Where opening a file or a widget tab selects it (UI-372); `undefined` before the frame rendered a view. */
export const SHOWN_VIEW = windowKey<ShownView | undefined>("shownView", undefined);

/** An opened tab to select once the frame renders `threadId` (none: the draft thread of `workspaceId`) in its
 * workspace's own view (UI-372): a file opened right after a thread switch, or while the workspace's views load. */
export interface PendingTab {
  readonly threadId: string | undefined;
  readonly workspaceId: string;
  readonly tabId: string;
}

export const PENDING_TAB = windowKey<PendingTab | undefined>("pendingTab", undefined);

/** A thread being started in a workspace (UI-023): shown while no thread is selected; the daemon thread is created
 * when its first message is sent. One per window. */
/** A model and an effort belong to the account they were chosen on. A native offer is scoped to one workspace and
 * daemon. */
export type DraftThread = { readonly workspaceId: string } & ModelChoice &
  (
    | { readonly pi?: true; readonly harness?: never; readonly selection?: never }
    | {
        readonly pi?: never;
        readonly harness: HarnessOption;
        readonly selection?: DefaultSelection;
      }
  );

/** A workspace's choice in this browser (UI-2141). Null follows the daemon's default. */
export function draftPin(workspaceId: string) {
  return windowKey<DraftPin | null>(`newChatDefault/${workspaceId}`, null, decodeDraftPin);
}

/** Whether the user has yet to choose: only then may the configured default apply (UI-2050). `pi` records that Pi
 * was chosen by hand; a chosen Pi model or effort says the same. */
export function undecided(draft: DraftThread): boolean {
  return (
    draft.harness === undefined &&
    draft.pi === undefined &&
    draft.model === undefined &&
    draft.thinkingLevel === undefined
  );
}

/** The model (`provider/id`) and effort chosen last on each account, by profile name (`pi` for Pi): what this
 * browser's next chat on that account starts with (UI-2054). */
export const LAST_MODELS = windowKey<Readonly<Record<string, ModelChoice>>>("lastModels", {}, decodeModelChoices);

/** Whether the model switcher is open: the message box leaves the focus alone meanwhile (UI-2052). */
export const SWITCHER_OPEN = windowKey<boolean>("modelSwitcher", false);

/** Counts the model and effort changes made in this window: each reads the session again wherever it shows. */
export const MODEL_REVISION = windowKey<number>("modelRevision", 0);

/** Threads whose model change is awaiting acknowledgement; their composers cannot send yet (UI-030). */
export const MODEL_CHANGING = windowKey<readonly string[]>("modelChanging", []);

export const DRAFT_THREAD = windowKey<DraftThread | undefined>("draftThread", undefined);

/** The workspace whose loaded accounts name no default, so its draft may be sent to Pi without asking (UI-2050). */
export const NO_DEFAULT_ACCOUNT = windowKey<string | undefined>("draft/noDefaultAccount", undefined);

/** The composer text of the {@link DRAFT_THREAD}; dropped with it. */
export const DRAFT_MESSAGE = windowKey<Draft>("draft/draftThread", EMPTY_DRAFT);

/** Outstanding image reads of the window's draft (UI-1970), each resolving to whether every file attached.
 * Only the handles live here. The resulting images belong to DRAFT_MESSAGE. */
export const DRAFT_READS = windowKey<readonly Promise<boolean>[]>("draft/imageReads", Object.freeze([]));

const READS = "chat/fileReads/";
/** Each conversation owns its outstanding file reads, including while its composer is unmounted (UI-1970). */
export function threadReadsKey(threadId: string): WindowKey<readonly Promise<boolean>[]> {
  return windowKey(`${READS}${threadId}`, DRAFT_READS.initial);
}

/** Reload waits for attachments in every composer before taking its snapshot (UI-2123). */
export function pendingReads(store: WindowStore): readonly Promise<boolean>[] {
  const threads = store.entries(READS).flatMap(([name]) => store.get(threadReadsKey(name.slice(READS.length))));
  return Object.freeze([...store.get(DRAFT_READS), ...threads]);
}

/** The first submit (or mic) has taken this draft. Hold the destination and message read-only through outstanding
 * image reads and the create call, even if the widget unmounts or the live session ends (UI-023, UI-1970). */
export const DRAFT_CREATING = windowKey<boolean>("draftCreating", false);

/** Handoff review is transient. Neither message text nor a grant belongs in persisted window state. */
export type HandoffRoute = Pick<InboxEntry, "id"> | InboxEntry;
export const HANDOFF = windowKey<"inbox" | HandoffRoute | undefined>("handoff", undefined);

/** The workspace whose delete confirmation is open (UI-020, DMN-028). */
export const DELETE_WORKSPACE = windowKey<string | undefined>("deleteWorkspace", undefined);

/** The workspace whose views reset confirmation is open (UI-1104). */
export const RESET_VIEWS = windowKey<string | undefined>("resetViews", undefined);

/** The thread whose title is being edited in place (UI-030). */
export const RENAMING_THREAD = windowKey<string | undefined>("renamingThread", undefined);

/** The thread whose composer takes the focus once shown, e.g. after `:notice` (UI-286); the composer clears it. */
export const FOCUS_COMPOSER = windowKey<string | undefined>("focusComposer", undefined);

/** An error of a failed action as reported; `key` is unique per window, so a message reported twice is two toasts, each
 * with its own time (UI-536). */
export interface ReportedError {
  readonly key: number;
  readonly text: string;
}

/** Errors of failed actions, oldest first, shown by the frame until dismissed or timed out (UI-536). */
export const ERRORS = windowKey<readonly ReportedError[]>("errors", []);

/** A message of an action that worked (UI-385), e.g. "Logged in to Anthropic"; `key` is unique per window. `info`: a
 * neutral toast, the action was taken but its outcome shows elsewhere (UI-1054). `undo`: takes the action back, offered
 * as the toast's Undo button (UI-376). */
export interface Success {
  readonly key: number;
  readonly text: string;
  readonly tone?: "info";
  readonly undo?: () => void;
}

/** Messages of actions that worked, oldest first, shown by the frame as success toasts that go by themselves. */
export const SUCCESSES = windowKey<readonly Success[]>("successes", []);

/** A request to log in to a provider (UI-382): the frame starts `auth.login` for `providerId` at once, or opens its
 * provider picker when it is `undefined`, then clears the request. Set it with `requestLogin(host, providerId?)`. */
export interface LoginRequest {
  readonly providerId: string | undefined;
}

export const LOGIN = windowKey<LoginRequest | undefined>("login", undefined);

/** Counts the logins and logouts this window made (UI-385): what reads the models omp offers (the header's model
 * list) reads them again when it changes. */
export const AUTH_REVISION = windowKey<number>("authRevision", 0);

/** A request to show a built-in widget (UI-274): the frame selects the tab holding `reference` in the current view,
 * else floats it in a panel of this window; `nonce` tells one request from the next. With `workspaceId` of another
 * workspace than the current one, it floats `reference { workspaceId }` (UI-741). With `instance`, only the node of
 * `reference` whose `instance` prop is `instance` answers, and a tab or panel the reveal opens renders
 * `reference { instance }` (UI-1105). */
export interface RevealRequest {
  readonly reference: string;
  readonly nonce: number;
  readonly workspaceId?: string;
  readonly instance?: string;
}

export const REVEAL_WIDGET = windowKey<RevealRequest | undefined>("revealWidget", undefined);

/** A running child thread a refused close lists (`details.children`, AGT-424). */
export interface ConflictChild {
  readonly threadId: string;
  readonly title: string;
}

/** A thread close the daemon refused while commands its agent started, or its child threads, still run (UI-744,
 * DMN-1075, AGT-424): the frame asks what to do with them, then repeats the call. */
export interface CloseRequest {
  readonly method: "threads.archive" | "threads.delete";
  readonly threadId: string;
  readonly runs: readonly RunInfo[];
  readonly children: readonly ConflictChild[];
}

export const CLOSE_THREAD = windowKey<CloseRequest | undefined>("closeThread", undefined);

/**
 * A request to open a declared job's row (its runs) in `omfp:jobs` showing `workspaceId` (UI-742); reveal `omfp:jobs`
 * with it to show it. `nonce` tells one request from the next.
 */
export interface OpenJobRequest {
  readonly workspaceId: string;
  readonly job: string;
  readonly nonce: number;
}

export const OPEN_JOB = windowKey<OpenJobRequest | undefined>("openJob", undefined);

/**
 * A request to show background job `jobId` of thread `threadId` in `omfp:background` (UI-1072): once that thread's
 * transcript holds the job, its row is opened as a press opens it (the chat scrolls to its card); reveal
 * `omfp:background` with it to show it. `nonce` tells one request from the next.
 */
export interface OpenBackgroundJobRequest {
  readonly threadId: string;
  readonly jobId: string;
  readonly nonce: number;
}

export const OPEN_BACKGROUND_JOB = windowKey<OpenBackgroundJobRequest | undefined>("openBackgroundJob", undefined);
