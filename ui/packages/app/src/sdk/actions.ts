/**
 * Thread actions shared by widgets, commands and the frame (UI-023, UI-026, UI-030, UI-1969..1971, UI-1973, UI-1975, UI-2179).
 * Keep a submitted draft with its destination. Failures land in the {@link ERRORS} slot the frame shows.
 */

import { CallError, effectUnknown } from "@omfp/client";
import { compactNumber } from "@omfp/kit";
import {
  type CloseJobs,
  type HarnessCatalog,
  type HarnessIdentity,
  type HarnessOption,
  INDEX_TOPIC,
  type RunInfo,
  type ThreadSummary,
} from "@omfp/protocol";
import { useMemo } from "react";
import { strings } from "../strings/index.ts";
import { isSkippedCompaction, tokensBefore } from "../vm/compaction.ts";
import { isBlank, isEmpty, isShellWithFiles, promptText, restoreFailedPrompt } from "../vm/composer.ts";
import { canReceiveNote } from "../vm/handoffs.ts";
import {
  createdThreadId,
  decodeHarnesses,
  defaultHarness,
  type ModelChoice,
  pinnedProfile,
  splitModel,
} from "../vm/header.ts";
import { adoptDraft, dropDraft } from "../vm/tab-choices.ts";
import { displayTitle, selectionAfterClosing } from "../vm/threads.ts";
import { messageEntryId } from "../vm/tree.ts";
import { adoptDraftView, dropDraftView } from "../vm/view-choices.ts";
import { currentWorkspaceId as workspaceOf } from "../vm/workspaces.ts";
import type { Snapshot } from "./frame-store.ts";
import { useSnapshot, useWindowState } from "./hooks.ts";
import { type OmfpHost, useHost } from "./host.tsx";
import { isObject } from "./json.ts";
import {
  CLOSE_THREAD,
  type CloseRequest,
  DRAFT_CREATING,
  DRAFT_MESSAGE,
  DRAFT_READS,
  DRAFT_THREAD,
  type Draft,
  type DraftThread,
  draftKey,
  draftPin,
  ERRORS,
  FOCUS_COMPOSER,
  LAST_MODELS,
  LOGIN,
  NO_DEFAULT_ACCOUNT,
  RENAMING_THREAD,
  SELECTED_THREAD,
  SUCCESSES,
  TAB_CHOICES,
  undecided,
  WORKSPACE_APP,
} from "./keys.ts";
import { indexLive } from "./launch-cache.ts";
import { currentViewChoices } from "./modus.ts";
import { type WindowKey, windowKey } from "./window-store.ts";

export interface ThreadActions {
  /** Shows `threadId` in this window (`undefined`: none); leaving an empty draft thread discards it (UI-023). */
  select(threadId: string | undefined): void;
  /** Shows the draft thread of `workspaceId` (UI-023); a draft started in another workspace moves there with its
   * text until submitted. A submitted draft keeps its destination (UI-1970). */
  openDraft(workspaceId: string): void;
  /** Drops the draft thread and its text. */
  discardDraft(): void;
  /** Creates the daemon thread with the draft's first message (text, images or both), then selects it. A failed
   * creation keeps the draft; a failed first prompt carrying a surviving thread ID transfers the unsent draft there
   * for retry. Selecting another chat before the reply keeps it selected (UI-1971). The composer can record
   * the receipt for the verified new thread before the draft unmounts (UI-1973). */
  sendDraft(accepted?: (threadId: string) => void): Promise<boolean>;
  /**
   * Creates the daemon thread as {@link ThreadActions.sendDraft} does — the draft's message, if any, its first one,
   * an empty draft too — then selects it; resolves to its id, `undefined` when that failed (reported, the draft kept).
   * `created` hears of acceptance before the draft composer closes. A window module's draft button uses it (the
   * live voice's mic makes the thread to talk to, UI-023).
   */
  createDraft(created?: (threadId: string) => void): Promise<string | undefined>;
  archive(threadId: string): Promise<void>;
  unarchive(threadId: string): Promise<void>;
  /** Immediately deletes the thread and its history, keeping its workspace (UI-026). */
  remove(threadId: string): Promise<void>;
  rename(threadId: string, title: string): Promise<void>;
  stop(threadId: string): Promise<void>;
  restart(threadId: string): Promise<void>;
  /** Continues the turn a daemon restart interrupted (`thread.resume`, UI-933); a refusal or a failed start is
   * reported. */
  resume(threadId: string): Promise<void>;
  /**
   * Forks `threadId` into a new thread of its workspace holding the conversation through entry `entryId` (the whole
   * session without one, `threads.fork`), then shows it with a success toast (UI-666). Resolves to the new thread's
   * id, `undefined` when it failed (reported).
   */
  fork(threadId: string, entryId?: string): Promise<string | undefined>;
  /**
   * {@link ThreadActions.fork} at a transcript message: its entry on the session's current branch, found in
   * `thread.tree` by role and timestamp (UI-661); a message the branch lacks is reported.
   */
  forkAtMessage(threadId: string, message: { role: string; timestamp?: number | null }): Promise<string | undefined>;
  /**
   * Has pi compact the thread's context (`thread.compact`), with `instructions` (trimmed; blank: none) as the focus of
   * its summary, then shows a success toast (UI-910, UI-1245). Refused with an error toast while the thread works (its
   * summary is not settled); a failure is reported. Resolves to whether pi compacted.
   */
  compact(threadId: string, instructions?: string): Promise<boolean>;
}

/** The message of a failed call or any thrown value; a daemon error carrying omp's stderr tail (a failed start,
 * `thread_failed`) ends with it on the lines after, so omp's own words show (UI-381). */
export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const tail = error instanceof CallError ? stderrTail(error) : undefined;
  return tail === undefined ? error.message : `${error.message}\n${tail}`;
}

/** Whether what the failed call asked for may have been done all the same (UI-1727): never say "not sent" then. */
export function mayHaveRun(error: unknown): boolean {
  return error instanceof CallError && effectUnknown(error.failure);
}

type PromptReview = "unknown" | "accepted";
const reminderKey = (field: WindowKey<Draft>) =>
  windowKey<PromptReview | undefined>(`check-before-resending/${field.name}`, undefined);

/** Why this draft requires review before another send (UI-1975, UI-2181). */
export function usePromptReview(field: WindowKey<Draft>): PromptReview | undefined {
  const key = useMemo(() => reminderKey(field), [field]);
  return useWindowState(key)[0];
}

export function usePromptReminder(field: WindowKey<Draft>): boolean {
  return usePromptReview(field) !== undefined;
}

/** Publish a restoration with its warning. Another refusal can add to an uncertain draft.
 * The first edit or discard retires the warning, even while the widget is unmounted. */
export function restorePromptDraft(
  window: OmfpHost["window"],
  field: WindowKey<Draft>,
  restored: Draft,
  result: "refused" | PromptReview,
): void {
  const key = reminderKey(field);
  const warn = result === "refused" ? window.get(key) : result;
  window.set(field, restored);
  if (!warn || window.get(field) !== restored) return;
  if (!window.get(key)) {
    const stop = window.subscribe(field, () => {
      stop();
      window.reset(key);
    });
  }
  window.set(key, warn);
}

/** The daemon's own message of a failed call, without its code; any other error's message. */
export function daemonMessage(error: unknown): string {
  if (error instanceof CallError && error.failure.kind === "daemon") {
    return error.failure.error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** The `stderrTail` of a daemon error's details, trimmed; `undefined` when it has none. */
function stderrTail({ failure }: CallError): string | undefined {
  if (failure.kind !== "daemon") {
    return undefined;
  }
  const details = failure.error.details;
  const tail = isObject(details) ? details.stderrTail : undefined;
  return typeof tail === "string" && tail.trim() !== "" ? tail.trim() : undefined;
}

/** The last key {@link reportError} gave: never reused, so a new error is never taken for one that just went. */
let lastErrorKey = 0;

/** Adds `error` to the window's error list, as its own entry even when the message repeats, and its messages (UI-521). */
export function reportError(host: OmfpHost, error: unknown): void {
  // A call the daemon does not offer was never sent: nothing went wrong that the user could act on.
  if (error instanceof CallError && error.failure.kind === "unsupported") {
    return;
  }
  const text = errorMessage(error);
  lastErrorKey += 1;
  const key = lastErrorKey;
  host.window.set(ERRORS, (errors) => [...errors, { key, text }]);
  host.notices.remember("error", text);
}

/**
 * The outcome of a user action (UI-385, UI-520): a success toast that goes by itself, also announced through the live
 * region and kept in the window's messages (UI-521); with `undo`, the toast offers to take the action back (UI-376).
 */
export function reportSuccess(host: OmfpHost, text: string, undo?: () => void): void {
  host.window.set(SUCCESSES, (shown) => [
    ...shown,
    { key: (shown.at(-1)?.key ?? 0) + 1, text, ...(undo === undefined ? {} : { undo }) },
  ]);
  host.announcer.announce(text);
  host.notices.remember("success", text);
}

/** A user action taken whose outcome shows elsewhere (UI-1054): as {@link reportSuccess}, but a neutral toast. */
export function reportTaken(host: OmfpHost, text: string): void {
  host.window.set(SUCCESSES, (shown) => [...shown, { key: (shown.at(-1)?.key ?? 0) + 1, text, tone: "info" as const }]);
  host.announcer.announce(text);
  host.notices.remember("info", text);
}

/** Asks the frame to log in (UI-382): to `providerId` at once, else through its provider picker. */
export function requestLogin(host: OmfpHost, providerId?: string): void {
  host.window.set(LOGIN, { providerId });
}

export function useReportError(): (error: unknown) => void {
  const host = useHost();
  return useMemo(() => (error: unknown) => reportError(host, error), [host]);
}

/** `reportSuccess` for widgets: the outcome of a user action as a success toast (UI-520). */
export function useReportSuccess(): (text: string) => void {
  const host = useHost();
  return useMemo(() => (text: string) => reportSuccess(host, text), [host]);
}

/** Opening and copying a URL omp opened on the daemon's host (UI-346, UI-347). */
export interface UrlActions {
  /** Opens `url` in a new tab of this browser, without access to this window. */
  open(url: string): void;
  /** Copies `url` to the clipboard with a success toast (UI-520); a refusal (or no clipboard: a page served over plain
   * HTTP from another machine) goes to the error list. */
  copy(url: string): void;
}

export function useUrlActions(): UrlActions {
  const host = useHost();
  return useMemo(
    () => ({
      open: (url) => {
        // The Linux desktop window's own way, which needs no click (UI-380): a login's page arrives seconds after it.
        const desktop = (window as Window & { omfpOpenExternal?: (url: string) => void }).omfpOpenExternal;
        if (desktop === undefined) {
          window.open(url, "_blank", "noopener");
        } else {
          desktop(url);
        }
      },
      copy: (url) => {
        // `navigator.clipboard` is missing outside secure contexts: the throw becomes the rejection.
        Promise.resolve()
          .then(() => navigator.clipboard.writeText(url))
          .then(
            () => reportSuccess(host, strings.chat.notice.copied),
            (error: unknown) => reportError(host, error),
          );
      },
    }),
    [host],
  );
}

/** The workspace this window works in, live: the selected thread's, else the draft thread's (UI-100). */
export function useCurrentWorkspaceId(): string | undefined {
  const [selected] = useWindowState(SELECTED_THREAD);
  const [draft] = useWindowState(DRAFT_THREAD);
  const [app] = useWindowState(WORKSPACE_APP);
  const host = useHost();
  return useSnapshot((snapshot) => {
    if (app !== undefined) {
      const id = app.workspaceId;
      return id !== undefined && (!indexLive(snapshot) || snapshot.index.workspaces.has(id)) ? id : undefined;
    }
    return (
      selectedWorkspace(snapshot, selected, draft) ??
      (selected === undefined || indexLive(snapshot) ? undefined : host.launchCache?.thread(selected))
    );
  });
}

/** The workspace this window works in: the selected thread's, else the draft thread's (UI-100). */
export function currentWorkspaceId(host: OmfpHost): string | undefined {
  const selected = host.window.get(SELECTED_THREAD);
  const snapshot = host.frames.getSnapshot();
  const app = host.window.get(WORKSPACE_APP);
  if (app !== undefined) {
    const id = app.workspaceId;
    return id !== undefined && indexLive(snapshot) && snapshot.index.workspaces.has(id) ? id : undefined;
  }
  const workspaceId = selectedWorkspace(snapshot, selected, host.window.get(DRAFT_THREAD));
  // An imperative action must not target a workspace known only to presentation hints.
  return host.browserStartup && workspaceId !== undefined && !snapshot.index.workspaces.has(workspaceId)
    ? undefined
    : workspaceId;
}

function selectedWorkspace(snapshot: Snapshot, selected: string | undefined, draft: DraftThread | undefined) {
  const summary = selected === undefined ? undefined : snapshot.index.threads.get(selected);
  return workspaceOf(selected, summary, draft);
}

/** The live transport and index, not launch hints, authorize prompt submission (UI-1602). */
export function canSendPrompt(host: OmfpHost, workspaceId?: string): boolean {
  const model = host.client.model;
  return (
    !host.browserStartup ||
    (model.connection.kind === "connected" &&
      model.topic(INDEX_TOPIC)?.sync.kind === "live" &&
      (workspaceId === undefined || model.index.workspaces.has(workspaceId)))
  );
}

export function useCanSendPrompt(workspaceId?: string): boolean {
  const host = useHost();
  return useSnapshot(
    (snapshot) =>
      !host.browserStartup ||
      (snapshot.connection.kind === "connected" &&
        indexLive(snapshot) &&
        (workspaceId === undefined || snapshot.index.workspaces.has(workspaceId))),
  );
}

/** UI-1760. Recheck the live chat and its local composer after any wait for the other machine's draft.
 * A heading makes a leading shell command or slash command part of the message. */
export function copyToChat(host: OmfpHost, selected: ThreadSummary, note: string, sourceId?: string) {
  return putChatDraft(host, selected, strings.shell.handoff.heading(note), sourceId);
}

function putChatDraft(host: OmfpHost, selected: ThreadSummary, text: string, sourceId?: string) {
  const {
    window,
    client: { model },
  } = host;
  const { workspaceId, id } = selected;
  const current = model.index.threads.get(id);
  if (
    window.get(WORKSPACE_APP) !== undefined ||
    model.connection.kind !== "connected" ||
    model.topic(INDEX_TOPIC)?.sync.kind !== "live" ||
    !model.index.workspaces.has(workspaceId) ||
    (sourceId !== undefined && model.index.threads.get(sourceId)?.workspaceId !== workspaceId) ||
    !current ||
    !canReceiveNote(current, workspaceId, sourceId) ||
    current.createdAt !== selected.createdAt ||
    current.approvalMode !== selected.approvalMode ||
    JSON.stringify(current.harness) !== JSON.stringify(selected.harness)
  )
    return "changed";
  const slot = draftKey(id);
  const draft = window.get(slot);
  if (!isEmpty(draft) || draft.pastes.length) return "occupied";
  window.set(slot, Object.freeze({ text, images: Object.freeze([]), pastes: Object.freeze([]) }));
  window.set(FOCUS_COMPOSER, id);
  return "copied";
}

/** UI-1784. Prepare text only. Sending stays with the composer and its live admission checks. */
export function preparePaletteRequest(
  host: OmfpHost,
  workspaceId: string,
  target:
    | { readonly kind: "current"; readonly thread: ThreadSummary }
    | { readonly kind: "new"; readonly profile: HarnessOption | "pi" },
  request: string,
) {
  const {
    window,
    client: { model },
  } = host;
  if (
    currentWorkspaceId(host) !== workspaceId ||
    !request.trim() ||
    request.length > 2000 ||
    !model.supports("palette.edit") ||
    !model.supports("palette.list")
  )
    return "changed";
  const text = strings.shell.palette.prompt(request.trim());
  if (target.kind === "current") {
    const { thread } = target;
    if (
      window.get(SELECTED_THREAD) !== thread.id ||
      thread.workspaceId !== workspaceId ||
      (thread.harness && thread.harness.tools !== "omfp")
    )
      return "changed";
    return putChatDraft(host, thread, text);
  }
  const { profile } = target;
  if (
    window.get(WORKSPACE_APP) !== undefined ||
    model.connection.kind !== "connected" ||
    model.topic(INDEX_TOPIC)?.sync.kind !== "live" ||
    !model.index.workspaces.has(workspaceId) ||
    (profile === "pi"
      ? !model.supports("threads.create")
      : profile.identity.tools !== "omfp" || !model.supports("harnesses.create"))
  )
    return "changed";
  const existing = window.get(DRAFT_THREAD);
  const message = window.get(DRAFT_MESSAGE);
  if (
    window.get(DRAFT_CREATING) ||
    host.composer.draftStartBlocked() ||
    !isEmpty(message) ||
    message.pastes.length ||
    (existing &&
      (window.get(SELECTED_THREAD) !== undefined ||
        existing.workspaceId !== workspaceId ||
        (existing.model !== undefined && !existing.harness && profile !== "pi") ||
        (existing.harness && existing.harness.offer !== (profile === "pi" ? undefined : profile.offer))))
  )
    return "occupied";
  if (!existing) window.set(currentViewChoices(host), dropDraftView);
  window.set(
    DRAFT_THREAD,
    Object.freeze(
      profile === "pi"
        ? {
            ...draftOn(window, workspaceId, undefined),
            ...(existing?.model !== undefined && !existing.harness && { model: existing.model }),
          }
        : draftOn(window, workspaceId, profile),
    ),
  );
  window.set(DRAFT_MESSAGE, Object.freeze({ text, images: Object.freeze([]), pastes: Object.freeze([]) }));
  window.set(SELECTED_THREAD, undefined);
  return "copied";
}

/** Drops what the window keeps for a thread that is archived or deleted: selection, draft, open editors (UI-026). */
function forget(host: OmfpHost, threadId: string): void {
  const { window } = host;
  for (const key of [SELECTED_THREAD, RENAMING_THREAD]) {
    if (window.get(key) === threadId) {
      window.set(key, undefined);
    }
  }
  window.reset(draftKey(threadId));
}

/** One first send, now represented by its indexed row. The message is still in the locked draft composer.
 * This window owns the association only until its own create settles (UI-2179). */
const STARTING_THREAD = windowKey<Readonly<{ id: string; draft: DraftThread }> | undefined>(
  "startingThread",
  undefined,
);

/** The first composer stays mounted through the change of row, including while its transcript loads. */
export function useDraftComposer(selected: string | undefined): DraftThread | undefined {
  const [draft] = useWindowState(DRAFT_THREAD);
  const [starting] = useWindowState(STARTING_THREAD);
  return selected === undefined ? draft : starting?.id === selected ? starting.draft : undefined;
}

function activeDraft(window: OmfpHost["window"]) {
  return window.get(DRAFT_THREAD) ?? window.get(STARTING_THREAD)?.draft;
}

/** Undo only the provisional selection. A later choice in this window wins (UI-1971). */
function returnToDraft(window: OmfpHost["window"]): void {
  const starting = window.get(STARTING_THREAD);
  if (!starting) return;
  window.set(DRAFT_THREAD, starting.draft);
  window.reset(STARTING_THREAD);
  if (window.get(SELECTED_THREAD) === starting.id) window.reset(SELECTED_THREAD);
}

/** Drops the draft thread with its message, the tabs it selected (UI-372) and the view chosen on it (UI-367). */
function discardDraft(host: OmfpHost): void {
  const draft = activeDraft(host.window);
  host.window.set(DRAFT_THREAD, undefined);
  host.window.reset(STARTING_THREAD);
  host.window.reset(DRAFT_MESSAGE);
  host.window.reset(DRAFT_READS);
  host.window.set(currentViewChoices(host), dropDraftView);
  if (draft !== undefined) {
    host.window.set(TAB_CHOICES, (choices) => dropDraft(choices, draft.workspaceId));
  }
}

/** A new chat on an account chosen by hand or by default (`undefined`: Pi), with the model and effort last used on it
 * (UI-2054). */
export function draftOn(
  window: OmfpHost["window"],
  workspaceId: string,
  harness: HarnessOption | undefined,
): DraftThread {
  const last = window.get(LAST_MODELS)[accountKey(harness?.identity)];
  return harness === undefined ? { ...last, workspaceId, pi: true } : { ...last, workspaceId, harness };
}

/** Keeps what was chosen on an account for its next new chat (UI-2054). */
export function rememberChoice(
  window: OmfpHost["window"],
  account: Pick<HarnessIdentity, "id"> | undefined,
  choice: ModelChoice,
): void {
  const { model, thinkingLevel } = choice;
  window.set(LAST_MODELS, (kept) => ({
    ...kept,
    [accountKey(account)]: {
      ...(model === undefined ? {} : { model }),
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    },
  }));
}

/** Profile names cannot hold a `:`, so Pi's slot is never a profile's. */
function accountKey(account: Pick<HarnessIdentity, "id"> | undefined): string {
  return account === undefined ? "omfp:pi" : account.id;
}

/** UI-2140, UI-2141. Opening the picker and sending before it loads must resolve the same model.
 * Only a catalog without a default or a pin may use the historical implicit Pi selection. */
export function defaultDraft(
  window: OmfpHost["window"],
  workspaceId: string,
  catalog: HarnessCatalog,
): DraftThread | "choose" | undefined {
  const pin = window.get(draftPin(workspaceId));
  const harness = pin ? pinnedProfile(catalog, pin) : defaultHarness(catalog);
  const choice = pin ? { kind: "pinned" as const, model: pin.model } : catalog.frontier;
  if (!harness) return choice ? "choose" : undefined;
  if (!choice) return draftOn(window, workspaceId, harness);
  if (choice.kind === "choose") return "choose";
  const model = `${harness.identity.kind}/${choice.model}`;
  const last = window.get(LAST_MODELS)[accountKey(harness.identity)];
  return {
    workspaceId,
    harness,
    model,
    selection: choice.kind,
    ...(last?.model === model && last.thinkingLevel !== undefined && { thinkingLevel: last.thinkingLevel }),
  };
}

/** {@link ThreadActions.openDraft}. */
function openDraft(host: OmfpHost, workspaceId: string): void {
  const { window } = host;
  if (window.get(WORKSPACE_APP) !== undefined) return;
  const current = activeDraft(window);
  if (
    (window.get(DRAFT_CREATING) || host.composer.draftStartBlocked()) &&
    current !== undefined &&
    current.workspaceId !== workspaceId
  ) {
    reportError(host, strings.shell.draft.wait);
    return;
  }
  const starting = window.get(STARTING_THREAD);
  if (starting) {
    window.set(SELECTED_THREAD, starting.id);
    return;
  }
  // A new draft opens on the default view; returning to the workspace's draft keeps the view chosen on it (UI-367).
  if (current?.workspaceId !== workspaceId) {
    window.set(currentViewChoices(host), dropDraftView);
  }
  // A new object each time: the draft's composer takes the focus again.
  window.set(
    DRAFT_THREAD,
    (current?.harness !== undefined || current?.pi) && current.workspaceId !== workspaceId
      ? { workspaceId }
      : { ...current, workspaceId },
  );
  window.set(SELECTED_THREAD, undefined);
}

/**
 * Creates the daemon thread of the draft with its message (text, images or both) as the first one, then selects it;
 * resolves to its id. Without a message nothing is created, unless called by {@link ThreadActions.createDraft}. A
 * failed creation keeps the draft; a failed first prompt carrying a surviving thread ID transfers the unsent draft
 * there for retry. Failures are reported. {@link DRAFT_CREATING} holds the draft read-only meanwhile. Only a
 * successful reply calls `created`, even if the index has already published the thread.
 */
async function createFromDraft(
  host: OmfpHost,
  action: "send" | "create",
  created?: (threadId: string) => void,
): Promise<string | undefined> {
  const { client, window } = host;
  const draft = window.get(DRAFT_THREAD);
  if (draft === undefined || window.get(DRAFT_CREATING) || host.composer.draftStartBlocked()) return;
  let chosen = draft;
  const available = () =>
    client.model.supports(chosen.harness ? "harnesses.create" : "threads.create") &&
    canSendPrompt(host, draft.workspaceId);
  if (!available()) return;
  // Opening the same draft again makes a fresh object for focus. Losing it even briefly ends this submit,
  // including when a replacement has the same workspace and model.
  const reads = window.get(DRAFT_READS);
  const original = window.get(DRAFT_MESSAGE);
  if (action === "send" && reads.length === 0 && isBlank(original)) return;
  const discarded = Promise.withResolvers<undefined>();
  let current = true;
  const changed = () => {
    if (!current) return;
    const next = activeDraft(window);
    if (
      next?.workspaceId !== draft.workspaceId ||
      next.pi !== draft.pi ||
      next.model !== draft.model ||
      next.selection !== draft.selection ||
      next.thinkingLevel !== draft.thinkingLevel ||
      next.harness !== draft.harness
    ) {
      current = false;
      window.reset(DRAFT_CREATING);
      discarded.resolve(undefined);
    }
  };
  const stop = window.subscribe(DRAFT_THREAD, changed);
  const stopStarting = window.subscribe(STARTING_THREAD, changed);
  window.set(DRAFT_CREATING, true);
  try {
    // Sent before the accounts loaded: ask for the default rather than let the message reach Pi (UI-2050).
    if (
      undecided(draft) &&
      window.get(NO_DEFAULT_ACCOUNT) !== draft.workspaceId &&
      client.model.supports("harnesses.list") &&
      client.model.supports("harnesses.create")
    ) {
      const listed = client
        .call("harnesses.list", { workspaceId: draft.workspaceId })
        .then(decodeHarnesses, () => undefined);
      const catalog = await Promise.race([listed, discarded.promise]);
      if (!current) return;
      if (!catalog) {
        reportError(host, strings.shell.header.profileError);
        return;
      }
      const preset = defaultDraft(window, draft.workspaceId, catalog);
      if (preset === "choose") {
        reportError(host, strings.shell.switcher.chooseManually);
        return;
      }
      if (preset) chosen = preset;
      if (!available()) return;
    }
    if (reads.length > 0) {
      const attached = await Promise.race([Promise.all(reads), discarded.promise]);
      if (!current || attached === undefined) return;
      const ready = window.get(DRAFT_MESSAGE);
      if (
        attached.includes(false) ||
        ready.text !== original.text ||
        ready.pastes !== original.pastes ||
        !available()
      ) {
        reportError(host, strings.shell.draft.review);
        return;
      }
    }
    if (!current) return;
    return await submitDraft(host, chosen, action, created, { current: () => current, discarded: discarded.promise });
  } finally {
    stop();
    stopStarting();
    if (current) {
      returnToDraft(window);
      window.reset(DRAFT_CREATING);
    }
  }
}

/** Follow a private notice until the create settles. A row on its own cannot identify the sender.
 * Two windows can start indistinguishable chats in the same workspace (PRT-753, UI-2179). */
function followStart(
  host: OmfpHost,
  draft: DraftThread,
  id: string,
  ownsDraft: () => boolean,
  identify: (value: unknown) => string | undefined,
) {
  const { window, frames } = host;
  let previous: ThreadSummary | undefined;
  let shown = false;
  const follow = () => {
    if (!ownsDraft()) return;
    const snapshot = frames.getSnapshot();
    const row = snapshot.index.threads.get(id);
    if (row === previous || !indexLive(snapshot)) return;
    previous = row;
    if (identify(row) !== id) {
      returnToDraft(window);
      return;
    }
    const open = window.get(DRAFT_THREAD);
    if (!open) return;
    shown = true;
    // Keep the original choices for rollback. A tab chosen on the new row survives acceptance.
    window.set(TAB_CHOICES, (choices) => ({ ...adoptDraft(choices, draft.workspaceId, id), drafts: choices.drafts }));
    adoptView(host, draft, id);
    window.set(STARTING_THREAD, Object.freeze({ id, draft: open }));
    window.reset(DRAFT_THREAD);
    if (window.get(SELECTED_THREAD) === undefined) window.set(SELECTED_THREAD, id);
  };
  follow();
  return { stop: frames.subscribe(follow), wasShown: () => shown } as const;
}

/** Submit only the prepared draft. An index event can open the created thread before its reply (UI-1749, UI-1971). */
async function submitDraft(
  host: OmfpHost,
  draft: DraftThread,
  action: "send" | "create",
  created: ((threadId: string) => void) | undefined,
  { current, discarded }: Readonly<{ current: () => boolean; discarded: Promise<void> }>,
): Promise<string | undefined> {
  const { client, window } = host;
  const message = window.get(DRAFT_MESSAGE);
  if (isShellWithFiles(message)) {
    reportError(host, strings.chat.composer.shellFiles);
    return;
  }
  const prompt = promptText(message);
  const images = message.images;
  if (action === "send" && prompt === "" && images.length === 0) return;
  const before = client.model.index.threads;
  const identify = (value: unknown) => createdThreadId(value, draft.workspaceId, draft.harness?.identity);
  const ownsDraft = () => current() && window.get(DRAFT_MESSAGE) === message;
  let announced: string | undefined;
  let following: ReturnType<typeof followStart> | undefined;
  const onThreadStart = (id: string) => {
    if (announced !== undefined || !ownsDraft()) return;
    announced = id;
    if (!before.has(id)) {
      following = followStart(host, draft, id, ownsDraft, identify);
      void discarded.then(following.stop);
    }
  };
  const matches = (id: string) => !before.has(id) && (announced === undefined || announced === id);
  // Join only a change already received by the model (UI-012, UI-2179). Waiting for a future publication
  // could strand a failed start. Forcing a commit here would also flush other chats' streaming deltas.
  const queuedFrame = (id: string | undefined) => {
    if (!id || !ownsDraft() || !matches(id)) return;
    if (client.model.index.threads.has(id) === host.frames.getSnapshot().index.threads.has(id)) return;
    const frame = Promise.withResolvers<void>();
    const stop = host.frames.subscribe(frame.resolve);
    return Promise.race([frame.promise, discarded]).finally(stop);
  };
  const warnAboutFirst = (reason: PromptReview = "unknown") => {
    if ((prompt !== "" || images.length > 0) && ownsDraft()) {
      restorePromptDraft(window, DRAFT_MESSAGE, message, reason);
    }
  };
  const adopt = (id: string, retry: boolean) => {
    if (!ownsDraft()) return;
    const starting = window.get(STARTING_THREAD);
    if (!starting) {
      window.set(TAB_CHOICES, (choices) => adoptDraft(choices, draft.workspaceId, id));
      adoptView(host, draft, id);
    }
    discardDraft(host);
    if (!starting && window.get(SELECTED_THREAD) === undefined) window.set(SELECTED_THREAD, id);
    if (retry && window.get(SELECTED_THREAD) === id) window.set(FOCUS_COMPOSER, id);
  };
  let accepted: string;
  try {
    const input = {
      ...(prompt === "" ? {} : { prompt }),
      ...(images.length === 0 ? {} : { images: [...images] }),
    };
    // A native account names its models without a provider.
    const nativeModel = draft.model === undefined ? undefined : splitModel(draft.model)?.modelId;
    const thread =
      draft.harness === undefined
        ? await client.call(
            "threads.create",
            {
              workspace: { id: draft.workspaceId },
              ...input,
              ...(draft.model === undefined ? {} : { model: draft.model }),
              ...(draft.thinkingLevel === undefined ? {} : { thinkingLevel: draft.thinkingLevel }),
            },
            onThreadStart,
          )
        : await client.call(
            "harnesses.create",
            {
              workspaceId: draft.workspaceId,
              offer: draft.harness.offer,
              access: draft.harness.identity.access,
              ...(draft.selection && { selection: draft.selection }),
              ...(nativeModel === undefined ? {} : { model: nativeModel }),
              ...(draft.thinkingLevel === undefined ? {} : { thinkingLevel: draft.thinkingLevel }),
              ...input,
            },
            onThreadStart,
          );
    const id = identify(thread);
    const paint = queuedFrame(id);
    if (paint) await paint;
    const indexed = id && client.model.index.threads.get(id);
    if (!id || !matches(id) || (indexed && identify(indexed) !== id)) {
      warnAboutFirst();
      reportError(host, strings.shell.handoff.uncertain);
      return;
    }
    // A reply alone is valid. A row already received or shown and then removed is a different case.
    if (!indexed && (paint || following?.wasShown())) {
      if (ownsDraft()) {
        warnAboutFirst("accepted");
        reportError(host, strings.shell.draft.removed(prompt !== "" || images.length > 0));
      }
      return action === "send" ? id : undefined;
    }
    accepted = id;
  } catch (error) {
    const uncertain = (prompt !== "" || images.length > 0) && mayHaveRun(error);
    if (ownsDraft() && error instanceof CallError && error.failure.kind === "daemon") {
      const details = error.failure.error.details;
      const threadId = isObject(details) ? details.threadId : undefined;
      const paint = queuedFrame(announced ?? (typeof threadId === "string" ? threadId : undefined));
      if (paint) await paint;
      if (ownsDraft() && typeof threadId === "string" && threadId.trim() !== "") {
        // A failure only supplies an id. Use the independent index before attaching any unsent text or images.
        if (!matches(threadId) || identify(client.model.index.threads.get(threadId)) !== threadId) {
          warnAboutFirst();
          reportError(host, `${strings.shell.handoff.uncertain} ${daemonMessage(error)}`);
          return;
        }
        const key = draftKey(threadId);
        const newer = window.get(key);
        const restored = isEmpty(newer) ? message : restoreFailedPrompt(newer, message);
        restorePromptDraft(window, key, restored, uncertain ? "unknown" : "refused");
        adopt(threadId, true);
      }
    }
    if (uncertain) warnAboutFirst();
    reportError(host, uncertain ? strings.shell.draft.maybeSent(errorMessage(error)) : error);
    return undefined;
  } finally {
    following?.stop();
  }
  // The daemon already accepted the first message. A broken widget cannot undo that fact or make a resend safe.
  if (!current()) return action === "send" ? accepted : undefined;
  try {
    if (typeof created === "function") created(accepted);
  } catch (error) {
    adopt(accepted, false);
    reportError(host, strings.shell.draft.receiptFailed(errorMessage(error)));
    // A dependent action (e.g. live voice) must stop. A plain send reports the message's outcome.
    return action === "send" ? accepted : undefined;
  }
  adopt(accepted, false);
  return accepted;
}

/** Gives `threadId` the view chosen on `draft`, while the window's draft is still that workspace's: reopening it
 * meanwhile (a new object, for the focus) keeps its view (UI-367). */
function adoptView(host: OmfpHost, draft: DraftThread, threadId: string): void {
  if (host.window.get(DRAFT_THREAD)?.workspaceId === draft.workspaceId) {
    host.window.set(currentViewChoices(host), (choices) => adoptDraftView(choices, threadId, choices.draft));
  }
}

/**
 * The runs and the running child threads a `conflict` of `threads.archive` or `threads.delete` lists (DMN-1075,
 * AGT-424); `undefined` for another failure, or a conflict listing neither.
 */
function conflictWork(error: unknown): Pick<CloseRequest, "runs" | "children"> | undefined {
  if (!(error instanceof CallError) || error.failure.kind !== "daemon" || error.failure.error.code !== "conflict") {
    return undefined;
  }
  const { details } = error.failure.error;
  if (!isObject(details)) return undefined;
  // The daemon's `RunInfo`s (DMN-1075).
  const runs = Array.isArray(details.runs) ? (details.runs as RunInfo[]) : [];
  const children = (Array.isArray(details.children) ? details.children : []).flatMap((child) =>
    isObject(child) && typeof child.threadId === "string"
      ? [{ threadId: child.threadId, title: typeof child.title === "string" ? child.title : "" }]
      : [],
  );
  return runs.length > 0 || children.length > 0 ? { runs, children } : undefined;
}

/**
 * Archives or deletes `threadId` (UI-026) — every entry point goes through here — with `jobs` saying what becomes of
 * the commands its agent started and its running child threads (DMN-1075, AGT-424). Without `jobs`, a `conflict`
 * listing them asks the frame's dialog ({@link CLOSE_THREAD}, UI-744), which calls again with the choice; any other
 * failure is reported. The window forgets the thread once it is closed; when the window showed it, it shows the next
 * thread of its workspace instead, else the workspace's draft thread, so the workspace and its view stay (UI-1023).
 */
export async function closeThread(
  host: OmfpHost,
  method: CloseRequest["method"],
  threadId: string,
  jobs?: CloseJobs,
): Promise<void> {
  const { index } = host.frames.getSnapshot();
  const workspaceId = index.threads.get(threadId)?.workspaceId;
  // From the index before the call: the closed thread's place in its workspace.
  const next = selectionAfterClosing(index.threads.values(), threadId);
  try {
    await host.client.call(method, jobs === undefined ? { threadId } : { threadId, jobs });
    const shown = host.window.get(SELECTED_THREAD) === threadId;
    forget(host, threadId);
    if (shown && next !== undefined) {
      host.window.set(SELECTED_THREAD, next);
    } else if (shown && workspaceId !== undefined && host.window.get(DRAFT_THREAD) === undefined) {
      openDraft(host, workspaceId);
    }
  } catch (error) {
    const work = jobs === undefined ? conflictWork(error) : undefined;
    if (work === undefined) {
      reportError(host, error);
    } else {
      host.window.set(CLOSE_THREAD, { method, threadId, ...work });
    }
  }
}

/** Deletes `threadIds` first (the daemon refuses a workspace that still has threads), then removes the workspace,
 * which deletes its folder (DMN-028), stopping at the first failure (reported to `ERRORS`); drops the draft thread
 * started in it. Resolves to whether everything worked. */
export async function removeWorkspace(
  host: OmfpHost,
  workspaceId: string,
  threadIds: readonly string[],
): Promise<boolean> {
  if (activeDraft(host.window)?.workspaceId === workspaceId) {
    discardDraft(host);
  }
  try {
    for (const threadId of threadIds) {
      forget(host, threadId);
      // The workspace goes with its folder: what the threads' agents started there goes too (DMN-1075).
      await host.client.call("threads.delete", { threadId, jobs: "kill" });
    }
    await host.client.call("workspaces.remove", { workspaceId });
    return true;
  } catch (error) {
    reportError(host, error);
    return false;
  }
}

export function threadActions(host: OmfpHost): ThreadActions {
  const { client, window } = host;
  const attempt = async (call: () => Promise<unknown>): Promise<void> => {
    try {
      await call();
    } catch (error) {
      reportError(host, error);
    }
  };
  return {
    select: (threadId) => {
      if (window.get(WORKSPACE_APP) !== undefined) return;
      const draft = window.get(DRAFT_MESSAGE);
      if (
        threadId !== undefined &&
        isBlank(draft) &&
        window.get(DRAFT_READS).length === 0 &&
        !host.composer.draftStartBlocked()
      ) {
        discardDraft(host);
      }
      window.set(SELECTED_THREAD, threadId);
    },
    openDraft: (workspaceId) => openDraft(host, workspaceId),
    discardDraft: () => discardDraft(host),
    sendDraft: async (accepted) => (await createFromDraft(host, "send", accepted)) !== undefined,
    createDraft: (created) => createFromDraft(host, "create", created),
    archive: (threadId) => closeThread(host, "threads.archive", threadId),
    unarchive: (threadId) => attempt(() => client.call("threads.unarchive", { threadId })),
    remove: (threadId) => closeThread(host, "threads.delete", threadId),
    rename: (threadId, title) => attempt(() => client.call("threads.update", { threadId, title })),
    stop: (threadId) => attempt(() => client.call("thread.stop", { threadId })),
    restart: (threadId) => attempt(() => client.call("thread.restart", { threadId })),
    resume: (threadId) => attempt(() => client.call("thread.resume", { threadId })),
    fork: (threadId, entryId) => forkThread(host, threadId, entryId),
    forkAtMessage: async (threadId, { role, timestamp }) => {
      if (typeof timestamp !== "number") {
        reportError(host, strings.shell.fork.noTimestamp);
        return undefined;
      }
      try {
        const entryId = messageEntryId(await client.call("thread.tree", { threadId }), role, timestamp);
        if (entryId === undefined) {
          reportError(host, strings.shell.fork.notOnBranch);
          return undefined;
        }
        return await forkThread(host, threadId, entryId);
      } catch (error) {
        reportError(host, error);
        return undefined;
      }
    },
    compact: (threadId, instructions) => compactThread(host, threadId, instructions),
  };
}

async function forkThread(host: OmfpHost, threadId: string, entryId: string | undefined): Promise<string | undefined> {
  try {
    const thread = await host.client.call("threads.fork", { threadId, ...(entryId === undefined ? {} : { entryId }) });
    if (host.window.get(WORKSPACE_APP) === undefined) host.window.set(SELECTED_THREAD, thread.id);
    reportSuccess(host, strings.shell.fork.forked(displayTitle(thread)));
    return thread.id;
  } catch (error) {
    reportError(host, error);
    return undefined;
  }
}

async function compactThread(host: OmfpHost, threadId: string, instructions: string | undefined): Promise<boolean> {
  const text = strings.shell.compaction;
  // Compacting would abort the running turn: the window leaves the turn alone (UI-910).
  if (host.frames.getSnapshot().index.threads.get(threadId)?.settled === false) {
    reportError(host, text.busy);
    return false;
  }
  const focus = instructions?.trim() ?? "";
  try {
    const result = await host.client.call("thread.compact", {
      threadId,
      ...(focus === "" ? {} : { instructions: focus }),
    });
    const before = tokensBefore(result);
    reportSuccess(host, text.compacted(before === undefined ? undefined : compactNumber(before)));
    return true;
  } catch (error) {
    // Nothing to compact is pi's skip, not a failure (UI-1245): a neutral toast, the transcript's row says it too.
    const reason = error instanceof CallError && error.failure.kind === "daemon" ? error.failure.error.message : "";
    if (isSkippedCompaction(reason)) {
      reportTaken(host, strings.chat.notice.compactionSkipped(reason));
    } else {
      reportError(host, error);
    }
    return false;
  }
}

/** {@link ThreadActions} of this window. */
export function useThreadActions(): ThreadActions {
  const host = useHost();
  return useMemo(() => threadActions(host), [host]);
}
