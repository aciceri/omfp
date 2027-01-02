/**
 * `omfp:composer`: queue chips (UI-062) and the composer (UI-060..064) of the selected thread. Multi-line input with
 * file picker, paste and drop (UI-2092), a phone layout with the saved account (UI-1271, UI-1272, UI-1762, UI-1770),
 * large pastes as chips (UI-357..UI-360), `/` command and `@` file completion (React Aria `Autocomplete` +
 * `TextArea` + `Menu` in a non-modal `Popover`, S-11, UI-732), omp's word completion as ghost text
 * (UI-175..UI-179), the send mode on the send button, Esc leaving the composer (never aborting), `Ctrl-C` clearing the
 * draft (restored by `u`) then aborting without restoring the queue (UI-063), `thread.abort` restoring it (the Abort
 * button, `Ctrl-C` in normal mode, UI-368), and drafts per thread. With no thread selected, the composer of the draft
 * thread (UI-023): its first message creates the thread. Send readiness and receipts stay visible while the daemon
 * answers and attachments load. The first receipt can carry typing focus into the new chat. Failures restore in
 * submission order, keeping a reminder on an uncertain draft (UI-1967, UI-1968, UI-1970, UI-1973..1975).
 */

import type { AvailableSlashCommand } from "@omfp/core";
import type { HarnessIdentity } from "@omfp/protocol";
import {
  Autocomplete,
  Badge,
  Button,
  ComposerBar,
  ComposerHint,
  Icon,
  IconButton,
  Kbd,
  Composer as KitComposer,
  StateMark,
  TextArea,
  type TextAreaProps,
  useWidthClass,
} from "omfp/kit";
import {
  activityOf,
  alternative,
  type Binding,
  behavior,
  canAbort,
  canSendPrompt,
  commandsOf,
  complete,
  composerCommandKeys,
  composerQueueModifier,
  DRAFT_CREATING,
  DRAFT_MESSAGE,
  DRAFT_READS,
  DRAFT_THREAD,
  type Draft,
  type DraftPartProps,
  type DraftThread,
  draftKey,
  EMPTY_DRAFT,
  errorMessage,
  FOCUS_COMPOSER,
  FRAME_LAYOUT,
  formatDuration,
  INTERRUPT_WINDOW_MS,
  imageAttachment,
  interruptAction,
  isBlank,
  isBusy,
  isSentEcho,
  isShellWithFiles,
  KEYMAP_BINDINGS,
  keyAction,
  keyLabel,
  keyToken,
  MODEL_CHANGING,
  type Modifiers,
  mayHaveRun,
  normalizePaste,
  type OmfpHost,
  preferredNewlineKey,
  preferredQueueKey,
  preferredSendKey,
  presetOf,
  promptText,
  rawPasteKeys,
  restoreCleared,
  restoreDraft,
  restoredImages,
  restoredTexts,
  SCOPE_ATTRIBUTE,
  SELECTED_THREAD,
  type SendMode,
  type SlashRoute,
  type Suggestion,
  SWITCHER_OPEN,
  scopesAt,
  sendMode,
  slashAction,
  slashLineCommands,
  slashSuggestions,
  strings,
  type ThreadActivity,
  threadReadsKey,
  type Update,
  uploadFile,
  useAnnounce,
  useCall,
  useCanSendPrompt,
  useCommand,
  useComposerHeld,
  useComposerParts,
  useDraftComposer,
  useHost,
  usePromptReminder,
  usePromptReview,
  useReportError,
  useSupports,
  useThread,
  useThreadActions,
  useThreadSummary,
  useWindowState,
  type WindowKey,
  type WordGhost,
  withSlashCommand,
} from "omfp/sdk";
import {
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  memo,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { AttachmentPicker, Attachments } from "./attachments.tsx";
import { useCompletions } from "./completion.tsx";
import { usePromptHistory } from "./history.ts";
import { useLineKeys } from "./line-keys.ts";
import { DraftSwitcher, ThreadSwitcher } from "./model.tsx";
import { PasteButton } from "./paste-button.tsx";
import { PasteChips, place, usePastes } from "./pastes.tsx";
import { trackPending } from "./pending.tsx";
import { testId, type WidgetProps } from "./props.ts";
import { QueueChips } from "./queue.tsx";
import { RunButton } from "./run.tsx";
import { SendStatus, trackPrompt, useDelivery, useFirstReceipt, useResumeTyping } from "./sending.tsx";
import { ABORTING, clearedDraftKey, useClock, useObservedElapsed, useSelectedThread } from "./state.ts";
import { SwarmLaunch } from "./swarm.tsx";
import { useCoarsePointer, useTouchTyping } from "./touch.ts";
import { GhostText, useWordCompletion } from "./word-completion.tsx";

const text = strings.chat.composer;

function useSwarmCommand(available: boolean, open: () => void) {
  useCommand({
    id: "swarm.open",
    aliases: ["swarm"],
    title: strings.swarm.command,
    enabled: (args) => available && !args?.length,
    run: open,
  });
}

function ChatSwarm({ workspaceId }: { workspaceId: string }) {
  const [open, setOpen] = useState(false);
  useSwarmCommand(useSupports("swarms.start"), () => setOpen(true));
  return open ? <SwarmLaunch workspaceId={workspaceId} source="chat" close={() => setOpen(false)} /> : null;
}

export function ComposerWidget(_props: WidgetProps) {
  const { threadId, view } = useSelectedThread();
  const draft = useDraftComposer(threadId);
  const host = useHost();
  const parts = useComposerParts(host.composer);
  const held = useComposerHeld(host.composer, threadId);
  const summary = useThreadSummary(threadId);
  const [launch, setLaunch] = useState(false);
  if (draft !== undefined) {
    return (
      <div className="omfp-composer-area">
        <DraftComposer draft={draft} launch={() => setLaunch(true)} />
        {launch && (
          <SwarmLaunch
            key={draft.workspaceId}
            workspaceId={draft.workspaceId}
            source="draft"
            close={() => setLaunch(false)}
          />
        )}
      </div>
    );
  }
  if (threadId === undefined || view === undefined) {
    return null;
  }
  const { state } = view;
  const activity = activityOf(state);
  const activityLabel =
    activity?.kind === "awaiting"
      ? text.activity.awaiting
      : activity?.kind === "thinking"
        ? (activity.preview ?? text.activity.thinking)
        : activity?.kind === "tool"
          ? (activity.intent ?? text.activity.tool(activity.name))
          : activity?.kind === "working"
            ? text.activity.working
            : undefined;
  // While a composer part holds the thread (the flavor's live voice talking on it) its panel replaces the composer
  // (UI-1078); the draft stays in the window, and `thread.abort` (UI-368: Ctrl-C, e.g. on work the voice delegated)
  // stays registered.
  return (
    <div className="omfp-composer-area">
      {parts.map((part) =>
        part.Panel === undefined ? null : <part.Panel key={part.id} threadId={threadId} state={state} />,
      )}
      {summary && <ChatSwarm key={`swarm/${threadId}`} workspaceId={summary.workspaceId} />}
      <QueueChips
        threadId={threadId}
        state={state}
        editable={!summary?.swarmId && summary?.readOnly !== true && !held}
      />
      {summary?.swarmId ? (
        <RunButton key={threadId} workspaceId={summary.workspaceId} threadId={threadId} runId={summary.swarmId} />
      ) : summary?.readOnly === true ? (
        <ReadOnlyNote threadId={threadId} parentId={summary.parentThreadId} abortable={canAbort(state)} />
      ) : held ? (
        <ThreadAbortCommand threadId={threadId} abortable={canAbort(state)} />
      ) : (
        <Composer
          key={threadId}
          threadId={threadId}
          busy={isBusy(state)}
          abortable={canAbort(state)}
          commands={state.commands}
          {...(activity === undefined || activityLabel === undefined
            ? {}
            : { activityKey: activity.key, activityKind: activity.kind, activityLabel })}
        />
      )}
    </div>
  );
}

/** `thread.abort` while the composer is hidden (UI-1078). */
function ThreadAbortCommand({ threadId, abortable }: { threadId: string; abortable: boolean }) {
  useThreadAbort(threadId, abortable);
  return null;
}

/**
 * In place of the composer of a read-only child (UI-1752, AGT-421): who started it, and Stop for its run; windows send
 * it nothing, its parent's agent steers it.
 */
function ReadOnlyNote({
  threadId,
  parentId,
  abortable,
}: {
  threadId: string;
  parentId: string | undefined;
  abortable: boolean;
}) {
  const { abort, aborting } = useThreadAbort(threadId, abortable);
  const actions = useThreadActions();
  const parent = useThreadSummary(parentId);
  return (
    <div className="omfp-composer omfp-composer--read-only" data-testid="composer-read-only">
      <span className="omfp-composer__note">
        {text.readOnly}
        {parentId === undefined ? null : (
          <>
            {" "}
            {text.startedBy}{" "}
            <Button size="sm" variant="quiet" data-testid="read-only-parent" onPress={() => actions.select(parentId)}>
              {parent === undefined || parent.title.trim() === "" ? parentId : parent.title}
            </Button>
          </>
        )}
      </span>
      {abortable && (
        <Button size="sm" data-testid="read-only-stop" isDisabled={aborting} onPress={abort}>
          {text.stopReadOnly}
        </Button>
      )}
    </div>
  );
}

/**
 * Registers `thread.abort` (UI-368) on `threadId`, enabled while `abortable`, and returns it with its in-flight state:
 * `thread.abort`, then the steering and follow-up messages omp gives back go into the thread's draft, their images too
 * (UI-1082).
 */
function useThreadAbort(
  threadId: string,
  abortable: boolean,
): { readonly abort: () => void; readonly aborting: boolean } {
  const { window } = useHost();
  const call = useCall();
  const announce = useAnnounce();
  const [, setDraft] = useWindowState(draftKey(threadId));
  const [abortingIds] = useWindowState(ABORTING);
  const aborting = abortingIds.includes(threadId);
  const abort = useCallback(() => {
    if (window.get(ABORTING).includes(threadId)) return;
    window.set(ABORTING, (previous) => (previous.includes(threadId) ? previous : [...previous, threadId]));
    call("thread.abort", { threadId })
      .then(
        (result) => {
          const { steering, followUp } = restoredTexts(result);
          const images = restoredImages(result);
          if (steering.length > 0 || followUp.length > 0 || images.length > 0) {
            setDraft((previous) => ({
              ...previous,
              text: restoreDraft(previous.text, steering, followUp),
              images: [...images, ...previous.images],
            }));
          }
          announce(strings.chat.announce.aborted);
        },
        () => announce(strings.chat.announce.abortFailed),
      )
      .finally(() => {
        window.set(ABORTING, (previous) => previous.filter((id) => id !== threadId));
      });
  }, [window, call, threadId, setDraft, announce]);
  useCommand({ id: "thread.abort", title: text.abortCommand, enabled: () => abortable && !aborting, run: abort });
  return { abort, aborting };
}

/**
 * The draft thread's composer (UI-023): Enter (or the button) creates the thread with the text and the pasted or
 * dropped files (UI-060, UI-2092) as first message; they stay when that fails. It takes the focus whenever the draft is
 * opened; Esc leaves it, discarding an empty draft. `@` completes the draft workspace's files (UI-732); with no
 * thread yet there are no `/` commands. The composer parts' draft buttons (the flavor's mic, UI-180) may create the
 * thread themselves; nothing is sent while a part holds the draft.
 */
function DraftComposer({ draft, launch }: { draft: DraftThread; launch: () => void }) {
  const swarms = useSupports("swarms.start");
  const actions = useThreadActions();
  const [message, setMessage] = useWindowState(DRAFT_MESSAGE);
  const review = usePromptReview(DRAFT_MESSAGE);
  const [reads, setReads] = useWindowState(DRAFT_READS);
  const reportError = useReportError();
  const host = useHost();
  const parts = useComposerParts(host.composer);
  const held = useComposerHeld(host.composer, undefined);
  const composing = useSyncExternalStore(host.composer.subscribe, host.composer.draftStartBlocked);
  const [creating] = useWindowState(DRAFT_CREATING);
  const destination = useSupports(draft.harness ? "harnesses.create" : "threads.create");
  const connected = useCanSendPrompt(draft.workspaceId);
  const canSend = connected && destination;
  /** The message is on its way: sent, taken by a part making the thread, or in a `threads.create` still pending
   * after the part gave up. It is read-only and takes no files meanwhile. */
  const locked = creating || held;
  const partProps: DraftPartProps = { disabled: !canSend || creating, ready: () => Promise.all(reads) };
  useSwarmCommand(swarms && !locked && !composing, launch);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const reading = reads.length > 0;
  const blank = isBlank(message) && !reading;
  const disabled = !canSend || locked || composing || blank;
  const touch = useTouchTyping();
  // A phone's composer shows no keys, even with a keyboard (UI-1273); Enter still follows the pointer (UI-421).
  const [layout] = useWindowState(FRAME_LAYOUT);
  const keyless = touch || layout === "mobile";
  const labels = strings.shell.draft;
  const accepted = useFirstReceipt(() => hasDesktopComposerFocus(host, DRAFT_MESSAGE));
  // biome-ignore lint/correctness/useExhaustiveDependencies: `draft` is a new object each time the draft is opened
  useEffect(() => {
    // The open switcher changes the draft too, and keeps the focus.
    if (!host.window.get(SWITCHER_OPEN)) inputRef.current?.focus();
  }, [draft, host]);
  const [switching] = useWindowState(SWITCHER_OPEN);
  const switched = useRef(false);
  useEffect(() => {
    // Closing it leads back to the message (UI-1972); a touch screen would raise its keyboard for that.
    if (switched.current && !switching && !touch) inputRef.current?.focus();
    switched.current = switching;
  }, [switching, touch]);
  const send = () => {
    if (disabled || host.window.get(DRAFT_THREAD) !== draft || host.window.get(DRAFT_MESSAGE) !== message) {
      return;
    }
    word.dismiss();
    void actions.sendDraft(accepted);
  };
  // Esc: Insert → View (UI-095), where the view was focused last.
  const leave = () => {
    if (isBlank(message) && !host.composer.draftStartBlocked()) {
      actions.discardDraft();
    }
    inputRef.current?.blur();
    host.commands.run("view.focus");
  };
  useFocusCommands(inputRef, leave);
  const composerBindings = useComposerBindings();
  const { insert, pastes, word, onSelect, keyDown, field } = useComposerInput({
    draft: message,
    setDraft: setMessage,
    inputRef,
    commands: [],
    workspaceId: draft.workspaceId,
    threadId: undefined,
    touch,
    locked,
    bindings: composerBindings.bindings,
  });
  useComposerCommands(inputRef, DRAFT_MESSAGE, pastes.onChange, () => send(), false, touch, locked);
  const attach = (files: readonly File[]) => {
    if (locked || host.window.get(DRAFT_CREATING) || files.length === 0) return;
    // A read belongs to the draft it started in: once that draft is gone (sent, discarded, its workspace removed),
    // its files join no other draft, even one opened before the read ends (a sent draft waited for them).
    const watch = watchDraft(host);
    const read = attachFiles(
      host,
      draft.workspaceId,
      files,
      (update) => {
        if (!watch.gone()) setMessage(update);
      },
      (error) => {
        if (!watch.gone()) reportError(error);
      },
    );
    trackRead(setReads, read);
    void read.then(watch.stop);
  };
  const dropped = fileInput(attach, (event) => {
    // A read-only field takes no paste, a large one included (it would become a chip).
    if (!locked) {
      pastes.onPaste(event);
    }
  });
  return (
    <>
      {parts.map((part) => part.DraftPanel && <part.DraftPanel key={part.id} {...partProps} />)}
      <form
        className="omfp-composer"
        data-testid="composer"
        data-draft="true"
        data-touch={touch || undefined}
        data-phone={layout === "mobile" || undefined}
        data-workspace-id={draft.workspaceId}
        {...{ [SCOPE_ATTRIBUTE]: "composer" }}
        onSelect={onSelect}
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
        onDragOver={(event) => event.preventDefault()}
        onDrop={dropped.onDrop}
        onKeyDownCapture={(event) => keyDown(event, { busy: false, send, leave })}
      >
        {draft.harness && (
          <p
            className="omfp-account"
            data-testid="draft-account"
            data-access={draft.harness.identity.access}
            title={`${strings.shell.header.profileName(draft.harness.identity)} · ${strings.shell.header.profileInfo(draft.harness.identity)}`}
          >
            <strong>{strings.shell.header.profileName(draft.harness.identity)}</strong>{" "}
            <span className="omfp-account__meta">{strings.shell.header.profileInfo(draft.harness.identity)}</span>
          </p>
        )}
        <SendStatus
          waiting={creating ? (reading ? labels.preparing : labels.starting) : reading ? text.reading : undefined}
          reminder={review && !creating ? (review === "accepted" ? text.accepted : text.checkThreads) : undefined}
          notice={blank || canSend ? undefined : connected && !draft.harness ? labels.needAccount : text.unavailable}
        />
        <KitComposer mode={insert ? "insert" : "normal"}>
          {field({
            keys: composerAriaKeys(composerBindings.sendKeys, undefined, composerBindings.newlineKeys, false),
            placeholder: labels.placeholder,
            onPaste: dropped.onPaste,
            onImages: attach,
          })}
          <ComposerBar
            lead={<DraftSwitcher key={draft.workspaceId} draft={draft} />}
            hints={
              keyless ? undefined : (
                <KeyHints
                  abortable={false}
                  interruptHint={false}
                  newlineKey={preferredNewlineKey(composerBindings.newlineKeys)}
                />
              )
            }
          >
            <AttachmentPicker disabled={locked} onFiles={attach} />
            {parts.map((part) => part.DraftButton && <part.DraftButton key={part.id} {...partProps} />)}
            <Button
              type="submit"
              variant={disabled ? "secondary" : "primary"}
              size="sm"
              icon={<Icon name="arrow-up" />}
              kbd={keyless ? undefined : keyLabel(preferredSendKey(composerBindings.sendKeys))}
              data-testid="send"
              data-mode="draft"
              isDisabled={disabled}
            >
              {keyless ? labels.sendShort : labels.send}
            </Button>
          </ComposerBar>
        </KitComposer>
      </form>
    </>
  );
}

function sendKey(mode: SendMode, sendKeys?: readonly string[], queueKeyList?: readonly string[]): string {
  return keyLabel(mode === "follow-up" ? preferredQueueKey(queueKeyList) : preferredSendKey(sendKeys));
}

function composerAriaKeys(
  sendKeys: readonly string[] | undefined,
  queueKeyList: readonly string[] | undefined,
  newlineKeys: readonly string[] | undefined,
  includeQueue: boolean,
): string {
  if (sendKeys === undefined && queueKeyList === undefined && newlineKeys === undefined) {
    return includeQueue
      ? "Enter Control+Enter Meta+Enter Shift+Enter Control+Q Alt+Enter Escape Tab ArrowRight"
      : "Enter Alt+Enter Escape Tab ArrowRight";
  }
  const bound = [...(sendKeys ?? []), ...(includeQueue ? (queueKeyList ?? []) : []), ...(newlineKeys ?? [])].map(
    ariaKeys,
  );
  return [...new Set([...bound, "Escape", "Tab", "ArrowRight"])].join(" ");
}

/** The key hints of the composer's bar (UI-148, UI-172); a touch screen has no such keys and shows none (UI-1273). The
 * `ctrl+c` hint comes first: when the row is short, the hints at its end give way (UI-480). */
function KeyHints({
  abortable,
  interruptHint,
  canRestore = false,
  newlineKey = "Alt-Enter",
}: {
  abortable: boolean;
  interruptHint: boolean;
  canRestore?: boolean;
  newlineKey?: string;
}) {
  return (
    <>
      {abortable &&
        (interruptHint ? (
          <ComposerHint className="omfp-composer__interrupt" role="status" data-testid="interrupt-hint">
            <Kbd>{keyLabel("Ctrl-c")}</Kbd> {text.interruptHint}
          </ComposerHint>
        ) : (
          <ComposerHint>
            <Kbd>{keyLabel("Ctrl-c")}</Kbd> {text.hint.interrupt}
          </ComposerHint>
        ))}
      {canRestore && (
        <ComposerHint data-testid="restore-draft-hint">
          <Kbd>{keyLabel("Esc")}</Kbd> <Kbd>u</Kbd> {text.hint.restore}
        </ComposerHint>
      )}
      <ComposerHint>
        <Kbd>{keyLabel(newlineKey)}</Kbd> {text.hint.newline}
      </ComposerHint>
      <ComposerHint>
        <Kbd>{keyLabel("Esc")}</Kbd> {text.hint.leave}
      </ComposerHint>
    </>
  );
}

/**
 * `inserted`, such as the line break of Alt+Enter (UI-060), replaces the selection, the caret after it; a read-only
 * field (the message on its way) takes none. The field's value and caret are set first so React, finding the same
 * value, leaves the caret where it is.
 */
function insertText(input: HTMLTextAreaElement, inserted: string, apply: (text: string) => void) {
  if (input.readOnly) {
    return;
  }
  const { selectionStart, selectionEnd, value } = input;
  const next = value.slice(0, selectionStart) + inserted + value.slice(selectionEnd);
  place(input, next, selectionStart + inserted.length);
  apply(next);
}

/**
 * The transcript of the composer's own chat: the first rendered one found walking up from the composer, so a kept
 * tab's hidden transcript or another chat earlier in the page never takes the focus (UI-400).
 */
function nearestTranscript(from: HTMLElement | null): HTMLElement | undefined {
  const selector = `[${SCOPE_ATTRIBUTE}="transcript"]`;
  for (let node = from?.parentElement; node; node = node.parentElement) {
    const found = [...node.querySelectorAll<HTMLElement>(selector)].find((element) => element.checkVisibility());
    if (found !== undefined) return found;
  }
  return undefined;
}

function modifiersOf(event: KeyboardEvent): Modifiers {
  return { shift: event.shiftKey, alt: event.altKey, ctrl: event.ctrlKey, meta: event.metaKey };
}

/**
 * The composer's own keys once its suggestions and prompt history had theirs (UI-060, UI-095): Enter sends (`send`
 * gets the mode), Alt+Enter breaks the line, Esc leaves, Tab and ArrowRight accept a shown word completion (`accept`,
 * UI-176); other keys stay in the text area, except the chords that do not send, which go on to the keymap.
 */
function composerKey(
  event: KeyboardEvent<HTMLElement>,
  input: HTMLTextAreaElement,
  actions: {
    busy: boolean;
    touch: boolean;
    ghost: boolean;
    onChange: (text: string) => void;
    send: (mode: SendMode) => void;
    leave: () => void;
    accept: (space: boolean) => void;
  },
): void {
  const modifiers = modifiersOf(event);
  const action = keyAction(event.key, modifiers, {
    busy: actions.busy,
    hasSuggestions: false,
    repeat: event.repeat,
    touch: actions.touch,
    ghost: actions.ghost,
  });
  if ((modifiers.ctrl || modifiers.alt || modifiers.meta) && event.key !== "Enter" && action.type !== "send") {
    return;
  }
  event.stopPropagation();
  if (action.type === "none") {
    return;
  }
  event.preventDefault();
  if (action.type === "send") {
    actions.send(action.mode);
  } else if (action.type === "newline") {
    insertText(input, "\n", actions.onChange);
  } else if (action.type === "leave") {
    actions.leave();
  } else if (action.type === "accept") {
    actions.accept(action.space);
  }
}

/** How long the keyboard may go on writing a sent message back; the same words after that are the user's. */
const ECHO_MS = 2_000;

/**
 * Keeps a touch keyboard from writing the message just sent back into the emptied field (UI-2095): call the returned
 * function with the text taken. Any other input ends the watch. The listener is the text area's own, so it runs before
 * React sees the change, which then finds none.
 */
function useSentEcho(
  inputRef: RefObject<HTMLTextAreaElement | null>,
  threadId: string,
  touch: boolean,
): (sent: string) => void {
  const { window } = useHost();
  const clock = useClock();
  const watch = useRef<{ readonly sent: string; readonly since?: number } | undefined>(undefined);
  useEffect(() => {
    const input = inputRef.current;
    if (input === null || !touch) return;
    const onInput = (event: Event) => {
      const watched = watch.current;
      if (watched === undefined) return;
      const since = watched.since ?? clock.now();
      const echo =
        window.get(draftKey(threadId)).text === "" &&
        clock.now() - since <= ECHO_MS &&
        isSentEcho(watched.sent, input.value, (event as InputEvent).inputType ?? "");
      watch.current = echo ? { sent: watched.sent, since } : undefined;
      if (echo) input.value = "";
    };
    input.addEventListener("input", onInput);
    return () => input.removeEventListener("input", onInput);
  }, [inputRef, threadId, touch, window, clock]);
  return useCallback((sent) => {
    watch.current = { sent };
  }, []);
}

/** `composer.focus`, and `focus.leave` while the focus is in the composer (UI-095). */
function useFocusCommands(inputRef: RefObject<HTMLTextAreaElement | null>, leave: () => void): void {
  useCommand({ id: "composer.focus", title: text.focus, run: () => inputRef.current?.focus() });
  useCommand({ id: "focus.leave", title: text.leave, scope: "composer", run: leave });
}

interface ActiveKey {
  readonly key: string;
  readonly modifiers: Modifiers;
  readonly repeat: boolean;
}

interface ComposerCommandTarget {
  readonly input: () => HTMLTextAreaElement | null;
  /** Whether it edits the draft kept in `slot` of `window`. */
  readonly edits: (window: OmfpHost["window"], slot: WindowKey<Draft>) => boolean;
  readonly onChange: (value: string) => void;
  readonly send: (mode: SendMode) => void;
  readonly busy: () => boolean;
  readonly touch: () => boolean;
  readonly locked: () => boolean;
  activeKey: ActiveKey | undefined;
}

const composerTargets = new Set<ComposerCommandTarget>();

function focusedComposerTarget(): ComposerCommandTarget | undefined {
  for (const target of composerTargets) {
    const input = target.input();
    if (input !== null && input === document.activeElement) return target;
  }
  return undefined;
}

/** The focused field may have remounted since a send began. Check its current window, draft and keyboard. */
function hasDesktopComposerFocus({ window }: OmfpHost, slot: WindowKey<Draft>): boolean {
  const target = focusedComposerTarget();
  return target?.edits(window, slot) === true && !target.touch() && window.get(FRAME_LAYOUT) !== "mobile";
}

function recordComposerKey(input: HTMLTextAreaElement, activeKey: ActiveKey): void {
  for (const target of composerTargets) {
    if (target.input() === input) {
      target.activeKey = activeKey;
      // A browser runs microtasks between this listener and the keymap's, which still needs the key: clear it after both.
      setTimeout(() => {
        if (target.activeKey === activeKey) target.activeKey = undefined;
      }, 0);
    }
  }
}

/** Enter or Shift+Enter without Ctrl/Meta/Alt: stays a newline on touch screens (UI-421). */
function isTouchNewlineEnter(active: ActiveKey | undefined): boolean {
  return (
    active !== undefined &&
    active.key === "Enter" &&
    !active.modifiers.ctrl &&
    !active.modifiers.meta &&
    !active.modifiers.alt
  );
}

function isPlainCtrlQ(active: ActiveKey | undefined): boolean {
  return (
    active !== undefined &&
    active.key.toLowerCase() === "q" &&
    active.modifiers.ctrl &&
    !active.modifiers.alt &&
    !active.modifiers.meta &&
    !active.modifiers.shift
  );
}

/** Effective insert-mode bindings for `composer.send`, `composer.queue`, and `composer.newline` (UI-1987). */
function useComposerBindings() {
  const host = useHost();
  const [bindings] = useWindowState(KEYMAP_BINDINGS);
  const commands = useSyncExternalStore(
    useCallback((listener) => host.commands.subscribe(listener), [host.commands]),
    () => host.commands.list(),
  );
  if (bindings === undefined) {
    return {
      bindings: undefined,
      sendKeys: undefined,
      queueKeys: undefined,
      newlineKeys: undefined,
    };
  }
  const targets = new Map<string, string>();
  for (const command of commands) {
    const preset = presetOf(command);
    if (preset !== undefined) {
      targets.set(command.id, preset.command);
    }
  }
  const targetOf = (id: string) => targets.get(id) ?? id;
  return {
    bindings,
    sendKeys: composerCommandKeys(bindings, "composer.send", targetOf),
    queueKeys: composerCommandKeys(bindings, "composer.queue", targetOf),
    newlineKeys: composerCommandKeys(bindings, "composer.newline", targetOf),
  };
}

/** Registers rebindable `composer.send`, `composer.queue` and `composer.newline` commands (UI-1987). */
function useComposerCommands(
  inputRef: RefObject<HTMLTextAreaElement | null>,
  slot: WindowKey<Draft>,
  onChange: (value: string) => void,
  send: (mode: SendMode) => void,
  busy: boolean,
  touch: boolean,
  locked: boolean,
): void {
  const host = useHost();
  const latest = useRef({ slot, onChange, send, busy, touch, locked });
  latest.current = { slot, onChange, send, busy, touch, locked };
  useEffect(() => {
    const target: ComposerCommandTarget = {
      input: () => inputRef.current,
      edits: (window, kept) => window === host.window && latest.current.slot.name === kept.name,
      onChange: (value) => latest.current.onChange(value),
      send: (mode) => latest.current.send(mode),
      busy: () => latest.current.busy,
      touch: () => latest.current.touch,
      locked: () => latest.current.locked,
      activeKey: undefined,
    };
    composerTargets.add(target);
    return () => {
      composerTargets.delete(target);
    };
  }, [host.window, inputRef]);
  useCommand({
    id: "composer.send",
    title: text.sendCommand,
    scope: "composer",
    enabled: () => {
      const target = focusedComposerTarget();
      if (target === undefined) return false;
      if (target.touch() && isTouchNewlineEnter(target.activeKey)) return false;
      return true;
    },
    run: () => {
      const target = focusedComposerTarget();
      if (target === undefined || target.activeKey?.repeat || target.locked()) return;
      target.send(sendMode(target.busy(), false));
    },
  });
  useCommand({
    id: "composer.queue",
    title: text.queueCommand,
    scope: "composer",
    enabled: () => {
      const target = focusedComposerTarget();
      if (target === undefined) return false;
      if (target.touch() && isTouchNewlineEnter(target.activeKey)) return false;
      if (!target.busy() && isPlainCtrlQ(target.activeKey)) return false;
      return true;
    },
    run: () => {
      const target = focusedComposerTarget();
      if (target === undefined || target.activeKey?.repeat || target.locked()) return;
      target.send(sendMode(target.busy(), true));
    },
  });
  useCommand({
    id: "composer.newline",
    title: text.newlineCommand,
    scope: "composer",
    enabled: () => focusedComposerTarget() !== undefined,
    run: () => {
      const target = focusedComposerTarget();
      const input = target?.input() ?? null;
      if (target === undefined || input === null || target.locked()) return;
      insertText(input, "\n", target.onChange);
    },
  });
}

interface ComposerTextAreaProps
  extends Omit<TextAreaProps, "className" | "label" | "hideLabel" | "rows" | "inputProps" | "inputRef" | "onPaste"> {
  readonly touch: boolean;
  /** The keys it answers, as `aria-keyshortcuts` writes them; the raw paste keys follow. */
  readonly keys: string;
  readonly inputRef: RefObject<HTMLTextAreaElement | null>;
  readonly onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  /** The word completion drawn after the caret (UI-175). */
  readonly ghost: WordGhost | undefined;
  /** A button at the end of its first line (UI-2199). */
  readonly action: ReactNode;
}

/** The text area of a composer, the thread's and the draft's (UI-060, UI-422), with its word completion (UI-175). */
function ComposerTextArea({ touch, keys, inputRef, onPaste, ghost, action, ...props }: ComposerTextAreaProps) {
  return (
    <div className="omfp-compose__ghost-host">
      <TextArea
        {...props}
        className="omfp-compose__field"
        label={text.label}
        hideLabel
        rows={touch ? 1 : 2}
        inputRef={inputRef}
        inputProps={{
          ...testId("composer-input"),
          // Prose (UI-422): autocorrect, capitals, the spell check and the keyboard's suggestions on, which React Aria's
          // `Autocomplete` would turn off as for a search field (its `autocomplete="off"` reaches Android's keyboard as
          // "no suggestions", which also stops its autocorrect); the on-screen keyboard's Enter reads "enter" on a
          // touch screen, where it makes a new line (UI-421), else "send".
          autoCorrect: "on",
          autoCapitalize: "sentences",
          spellCheck: true,
          autoComplete: "on",
          enterKeyHint: touch ? "enter" : "send",
          "aria-keyshortcuts": `${keys} ${ariaKeys(rawPasteKeys())}`,
          onPaste,
        }}
      />
      {ghost !== undefined && <GhostText inputRef={inputRef} ghost={ghost} />}
      {action}
    </div>
  );
}

/** `Ctrl-Shift-v` as `aria-keyshortcuts` writes it: `Control+Shift+V`. */
function ariaKeys(keys: string): string {
  return keys
    .split("-")
    .map((part) => (part === "Ctrl" ? "Control" : part.length === 1 ? part.toUpperCase() : part))
    .join("+");
}

/**
 * Watches the draft thread open now (UI-023): `gone()` turns true once it is discarded (sent, Esc, its workspace
 * removed), whatever draft opens after it; `stop()` ends the watch.
 */
function watchDraft(host: OmfpHost): { gone: () => boolean; stop: () => void } {
  let gone = host.window.get(DRAFT_THREAD) === undefined;
  const stop = host.window.subscribe(DRAFT_THREAD, () => {
    if (host.window.get(DRAFT_THREAD) === undefined) {
      gone = true;
    }
  });
  return { gone: () => gone, stop };
}

/** Both composers retain the actual work so a reload can wait for it (UI-1970, UI-2123). */
function trackRead(setReads: (change: Update<readonly Promise<boolean>[]>) => void, read: Promise<boolean>) {
  setReads((previous) => Object.freeze([...previous, read]));
  void read.then(() => setReads((previous) => Object.freeze(previous.filter((pending) => pending !== read))));
}

/**
 * Read and fit each image (UI-1081) and upload every other file for the agent (UI-2092), keeping file order. A bad file
 * is reported separately so the rest of the selection can still be attached. Return false if a pending submit needs
 * review (UI-1970).
 */
async function attachFiles(
  host: OmfpHost,
  workspaceId: string | undefined,
  files: readonly File[],
  setDraft: (update: (previous: Draft) => Draft) => void,
  reportError: (message: string) => void,
): Promise<boolean> {
  const read = await Promise.all(
    files.map(async (file) => {
      if (!file.type.startsWith("image/")) {
        try {
          if (workspaceId === undefined) throw new Error(text.upload.offline);
          return { upload: await uploadFile(host, workspaceId, file) };
        } catch (error) {
          reportError(text.failedAttachment(file.name, errorMessage(error)));
          return undefined;
        }
      }
      try {
        const { mime, bytes } = await fitImage(file);
        const image = imageAttachment(mime, bytes);
        return image && { image };
      } catch {
        reportError(text.unreadableAttachment(file.name));
        return undefined;
      }
    }),
  );
  const images = read.flatMap((attached) => (attached && "image" in attached ? [attached.image] : []));
  const uploads = read.flatMap((attached) => (attached && "upload" in attached ? [attached.upload] : []));
  if (images.length + uploads.length > 0) {
    setDraft((previous) => ({
      ...previous,
      images: [...previous.images, ...images],
      ...(uploads.length === 0 ? {} : { files: [...(previous.files ?? []), ...uploads] }),
    }));
  }
  return images.length + uploads.length === files.length;
}

/** The most base64 an attached image keeps as it is: pi's own limit for a prompt's image (UI-1081). */
const IMAGE_MAX_BASE64 = 4.5 * 1024 * 1024;
/** The longest side of an image scaled down to fit (pi's). */
const IMAGE_MAX_SIDE = 2000;

/** The length of the base64 of `bytes` bytes. */
function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

/**
 * `file`'s type and bytes as attached (UI-1081). An image whose base64 is over {@link IMAGE_MAX_BASE64} — a full-screen
 * screenshot easily is — is scaled to fit {@link IMAGE_MAX_SIDE} and re-encoded as PNG, or JPEG if still over: pi would
 * shrink it so anyway, and the message travels in one WebSocket frame of at most `MAX_FRAME_BYTES`. One the browser
 * cannot decode is left as it is, for the daemon to say why it cannot take it.
 */
async function fitImage(file: File): Promise<{ mime: string; bytes: Uint8Array }> {
  const original = async () => ({ mime: file.type, bytes: new Uint8Array(await file.arrayBuffer()) });
  if (base64Length(file.size) <= IMAGE_MAX_BASE64) {
    return original();
  }
  const bitmap = await createImageBitmap(file).catch(() => undefined);
  if (bitmap === undefined) {
    return original();
  }
  const scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = new OffscreenCanvas(
    Math.max(1, Math.round(bitmap.width * scale)),
    Math.max(1, Math.round(bitmap.height * scale)),
  );
  canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  let blob = await canvas.convertToBlob({ type: "image/png" });
  if (base64Length(blob.size) > IMAGE_MAX_BASE64) {
    blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
  }
  return { mime: blob.type, bytes: new Uint8Array(await blob.arrayBuffer()) };
}

/**
 * File paste and drop of a composer (UI-060, UI-2092): pasted or dropped files go to `attach`; any other paste goes to
 * `onTextPaste`. The thread's composer and the draft thread's (UI-023) share it.
 */
function fileInput(
  attach: (files: readonly File[]) => void,
  onTextPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void,
) {
  return {
    onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const files = [...event.clipboardData.files];
      if (files.length > 0) {
        event.preventDefault();
        attach(files);
        return;
      }
      onTextPaste(event);
    },
    onDrop: (event: DragEvent<HTMLFormElement>) => {
      event.preventDefault();
      attach([...event.dataTransfer.files]);
    },
  };
}

/**
 * The input both composers share (UI-060): large pastes as chips (UI-357), the `/` and `@` suggestions (UI-732), the
 * word completion (UI-175), the line keys (UI-760) and the composer's keys over `draft`, and whether the text area has
 * the focus (`insert`: the keymap is in insert mode, UI-098, drawn as the gradient border, UI-172). While `locked`, the
 * suggestions insert nothing, Alt+Enter breaks no line and no word completion is accepted: only leaving works.
 */
function useComposerInput({
  draft,
  setDraft,
  inputRef,
  commands,
  workspaceId,
  threadId,
  onCommand,
  touch,
  locked = false,
  onTyped,
  onModifiers,
  onKey,
  onLineStep,
  bindings,
}: {
  draft: Draft;
  setDraft: (update: (previous: Draft) => Draft) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  commands: readonly Suggestion[];
  workspaceId: string | undefined;
  threadId: string | undefined;
  onCommand?: (suggestion: Suggestion) => void;
  touch: boolean;
  locked?: boolean;
  /** Typing, once the draft and the suggestions followed it. */
  onTyped?: () => void;
  /** The modifiers held at each key down in the text area. */
  onModifiers?: (modifiers: Modifiers) => void;
  /** A key after the suggestions' and before the composer's: whether it took the key (ending the word completion). */
  onKey?: (event: KeyboardEvent<HTMLElement>) => boolean;
  /** `Ctrl-p` / `Ctrl-n` at the first / last line while no suggestion shows: whether it took the key (which ends the
   * word completion, UI-177). */
  onLineStep?: (direction: "up" | "down") => boolean;
  /** Live window keymap bindings when mounted inside the frame (UI-1987). */
  bindings?: readonly Binding[] | undefined;
}) {
  const host = useHost();
  const fingers = useCoarsePointer();
  const [insert, setInsert] = useState(false);
  const pastes = usePastes(draft, setDraft, inputRef);
  const completions = useCompletions({
    inputRef,
    value: draft.text,
    commands,
    workspaceId,
    threadId,
    onChange: pastes.onChange,
    ...(onCommand === undefined ? {} : { onCommand }),
  });
  const word = useWordCompletion({
    inputRef,
    value: draft.text,
    workspaceId,
    enabled: !touch && !completions.open,
  });
  const typed = (value: string) => {
    pastes.onChange(value);
    completions.typed();
    word.typed();
    onTyped?.();
  };
  useLineKeys(inputRef, typed, draft.pastes, (direction) => {
    if (completions.open || onLineStep?.(direction) !== true) {
      return false;
    }
    word.dismiss();
    return true;
  });
  // Captured before React Aria's Autocomplete: while no suggestion list is open the text area keeps its own keys
  // (arrows move the caret), and the composer's bindings apply. Chords other than the send ones (Ctrl-C, Alt-a, …)
  // go on to the keymap (UI-095).
  const keyDown = (
    event: KeyboardEvent<HTMLElement>,
    keys: { busy: boolean; send: (mode: SendMode) => void; leave: () => void },
  ) => {
    if (event.target !== inputRef.current || event.nativeEvent.isComposing) {
      return;
    }
    const modifiers = modifiersOf(event);
    recordComposerKey(inputRef.current, { key: event.key, modifiers, repeat: event.repeat });
    pastes.onKeyDown(event, modifiers);
    onModifiers?.(modifiers);
    if (!locked && completions.onKeyDown(event, inputRef.current)) {
      return;
    }
    if (onKey?.(event)) {
      word.dismiss();
      event.stopPropagation();
      return;
    }
    if (bindings !== undefined) {
      // Word completion ghost accept stays local to the composer (UI-176).
      const plain = !modifiers.shift && !modifiers.alt && !modifiers.ctrl && !modifiers.meta;
      if (word.ghost !== undefined && plain && (event.key === "Tab" || event.key === "ArrowRight")) {
        event.stopPropagation();
        event.preventDefault();
        if (!locked) {
          word.accept(event.key === "Tab", pastes.onChange);
        }
        return;
      }
      // When the completion menu is open and did not claim Enter (modified Enter or no highlighted option), run the
      // active insert-mode binding before React Aria's Autocomplete can consume Enter (UI-1987).
      if (completions.open && event.key === "Enter") {
        event.stopPropagation();
        const token = keyToken(event.nativeEvent);
        const binding = token === undefined ? undefined : bindings.find((b) => b.mode === "insert" && b.keys === token);
        if (binding !== undefined) {
          const args = binding.args ?? [];
          const command = host.commands.resolve(binding.command, scopesAt(inputRef.current), args);
          if (command !== undefined && (binding.source !== "palette" || presetOf(command) !== undefined)) {
            event.preventDefault();
            void command.run(args);
          }
        }
      }
      return;
    }
    composerKey(event, inputRef.current, {
      busy: keys.busy,
      touch,
      ghost: word.ghost !== undefined,
      onChange: pastes.onChange,
      send: keys.send,
      leave: keys.leave,
      accept: (space) => {
        if (!locked) {
          word.accept(space, pastes.onChange);
        }
      },
    });
  };
  const onSelect = (event: SyntheticEvent) => {
    completions.onSelect(event);
    word.onSelect(event);
  };
  const pasteText = (pasted: string) => {
    const input = inputRef.current;
    if (input === null) return;
    // A button pressed with a key has the focus, and goes once the box has text.
    if (input.form?.contains(document.activeElement)) input.focus();
    if (!pastes.take(pasted, input)) insertText(input, normalizePaste(pasted), typed);
  };
  /** The attached images and files, the paste chips and the text area with its suggestions. */
  const field = ({
    keys,
    placeholder,
    onPaste,
    onImages,
    onBlur,
  }: {
    keys: string;
    placeholder: string;
    onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
    /** Takes the pictures of the Paste button (UI-2199). */
    onImages: (images: readonly File[]) => void;
    onBlur?: () => void;
  }) => (
    <>
      {(draft.images.length > 0 || draft.files !== undefined) && (
        <Attachments draft={draft} setDraft={setDraft} locked={locked} />
      )}
      {draft.pastes.length > 0 && <PasteChips draft={draft} setDraft={setDraft} inputRef={inputRef} locked={locked} />}
      <Autocomplete inputValue={draft.text} onInputChange={typed}>
        <ComposerTextArea
          touch={touch}
          keys={keys}
          placeholder={placeholder}
          onFocus={() => setInsert(true)}
          onBlur={() => {
            onBlur?.();
            setInsert(false);
            word.dismiss();
          }}
          isReadOnly={locked}
          inputRef={inputRef}
          onPaste={onPaste}
          ghost={word.ghost}
          action={fingers && !locked && draft.text === "" && <PasteButton onText={pasteText} onImages={onImages} />}
        />
        {!locked && completions.menu}
      </Autocomplete>
    </>
  );
  return { insert, pastes, word, onSelect, keyDown, field };
}

/**
 * The thread's `/` commands: those of the last `available_commands_update` (UI-060), or, while the state has none,
 * `thread.commands` asked once the draft starts with `/` (`slash`): showing or focusing the composer asks nothing
 * (UI-998).
 */
function useThreadCommands(
  threadId: string,
  known: readonly AvailableSlashCommand[],
  slash: boolean,
): readonly AvailableSlashCommand[] {
  const call = useCall();
  const [fetched, setFetched] = useState<readonly AvailableSlashCommand[]>([]);
  const [wanted, setWanted] = useState(false);
  const missing = known.length === 0;
  if (missing && slash && !wanted) {
    setWanted(true);
  }
  const ask = missing && wanted;
  useEffect(() => {
    if (!ask) {
      return;
    }
    let live = true;
    call("thread.commands", { threadId }).then(
      (result) => {
        if (live) {
          setFetched(commandsOf(result));
        }
      },
      // Without the list, `/` simply offers nothing until the next `available_commands_update`.
      () => {},
    );
    return () => {
      live = false;
    };
  }, [call, ask, threadId]);
  return missing ? fetched : known;
}

/**
 * The thread's announced `/` commands as window commands while its thread is the selected one (UI-1083): `:/<name>
 * [args]` puts `/<name> [args]` at the start of the draft (UI-1084), then the caret at its end in the focused composer;
 * nothing is sent. The list is the one the composer has, so showing the thread still asks for none (UI-998).
 */
function useSlashLineCommands(
  threadId: string,
  commands: readonly AvailableSlashCommand[],
  setDraft: (update: (previous: Draft) => Draft) => void,
  inputRef: RefObject<HTMLTextAreaElement | null>,
): void {
  const host = useHost();
  const latest = useRef({ commands, setDraft });
  latest.current = { commands, setDraft };
  const listed = JSON.stringify(slashLineCommands(commands));
  useEffect(() => {
    const removers = (JSON.parse(listed) as ReturnType<typeof slashLineCommands>).map((command) =>
      host.commands.register({
        id: command.id,
        title: command.title,
        description: command.description,
        aliases: command.aliases,
        enabled: () => host.window.get(SELECTED_THREAD) === threadId,
        run: (args) => {
          const text = withSlashCommand(
            host.window.get(draftKey(threadId)).text,
            command.name,
            args,
            latest.current.commands,
          );
          // The field's value and caret first, so React, finding the same value, leaves the caret at the end.
          const input = inputRef.current;
          if (input !== null) {
            input.value = text;
            input.focus();
            input.setSelectionRange(text.length, text.length);
          }
          latest.current.setDraft((previous) => ({ ...previous, text }));
        },
      }),
    );
    return () => {
      for (const remove of removers) {
        remove();
      }
    };
  }, [host, threadId, listed, inputRef]);
}

/**
 * The composer of one thread; mount it with `key={threadId}`. It takes the few facts of the thread state it needs,
 * so a thread event (a streamed delta) does not render it again, and a key press renders the input but not the
 * action bar.
 */
export const Composer = memo(function Composer({
  threadId,
  busy,
  abortable,
  commands: known,
  activityKey,
  activityKind,
  activityLabel,
}: {
  threadId: string;
  busy: boolean;
  abortable: boolean;
  commands: readonly AvailableSlashCommand[];
  activityKey?: string;
  activityKind?: ThreadActivity["kind"];
  activityLabel?: string;
}) {
  const host = useHost();
  const call = useCall();
  const announce = useAnnounce();
  const clock = useClock();
  const [draft, setDraft] = useWindowState(draftKey(threadId));
  const checkThread = usePromptReminder(draftKey(threadId));
  const [cleared, setCleared] = useWindowState(clearedDraftKey(threadId));
  /** When `Ctrl-C` last cleared the draft: a second press within {@link INTERRUPT_WINDOW_MS}, with no typing in
   * between, aborts (UI-063). */
  const lastInterrupt = useRef<number | undefined>(undefined);
  /** "Ctrl-C again to abort" shows while a second press would abort. */
  const [interruptHint, setInterruptHint] = useState(false);
  const [queueHeld, setQueueHeld] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const box = useRef<HTMLFormElement>(null);
  const tight = useWidthClass(box, (width, rem) => width > 0 && width < TIGHT_BELOW_REM * rem);
  const touch = useTouchTyping();
  // A phone's composer shows no keys, even with a keyboard (UI-1273); Enter still follows the pointer (UI-421).
  const [layout] = useWindowState(FRAME_LAYOUT);
  const keyless = touch || layout === "mobile";
  // The user's `!command` this composer sent, until `thread.prompt` answers when it ended: no run of the agent shows
  // it, so the activity row does, with Abort (UI-1053).
  const [shell, setShell] = useState<{ readonly key: string; readonly command: string } | undefined>(undefined);
  const row =
    activityKey !== undefined && activityKind !== undefined && activityLabel !== undefined
      ? { key: activityKey, kind: activityKind, label: activityLabel }
      : shell === undefined
        ? undefined
        : { key: shell.key, kind: "tool" as const, label: text.activity.tool(shell.command) };
  const [focusRequest, setFocusRequest] = useWindowState(FOCUS_COMPOSER);
  // Asked to take the focus once shown, e.g. after `:notice` (UI-286) or editing a queued chip (UI-1988).
  useEffect(() => {
    if (focusRequest === threadId) {
      const input = inputRef.current;
      if (input !== null) {
        input.focus();
        const end = input.value.length;
        input.setSelectionRange(end, end);
      }
      setFocusRequest(undefined);
    }
  }, [focusRequest, threadId, setFocusRequest]);
  const mode = sendMode(busy, queueHeld);
  const other = alternative(mode);
  // Native harnesses interpret their slash commands. Pi's local routes apply to its command interface only.
  const routes = useSupports("thread.commands", threadId);
  const commands = useThreadCommands(threadId, known, routes && draft.text.startsWith("/"));
  const history = usePromptHistory(threadId, draft, setDraft, inputRef);
  useSlashLineCommands(threadId, commands, setDraft, inputRef);
  const summary = useThreadSummary(threadId);
  const destination = layout === "mobile" ? summary?.harness : undefined;
  const composerBindings = useComposerBindings();
  const { insert, pastes, word, onSelect, keyDown, field } = useComposerInput({
    draft,
    setDraft,
    inputRef,
    commands: routes ? slashSuggestions(draft.text, commands) : [],
    workspaceId: summary?.workspaceId,
    threadId,
    onCommand: (suggestion) => setDraft((previous) => ({ ...previous, text: complete(suggestion) })),
    touch,
    bindings: composerBindings.bindings,
    onTyped: () => {
      // Typing ends a history walk; the recalled text stays as the draft (UI-362).
      history.end();
      // Typing ends a `Ctrl-C` sequence: the next press clears what was typed rather than aborting (UI-063).
      lastInterrupt.current = undefined;
      setInterruptHint(false);
    },
    onModifiers: (modifiers) => setQueueHeld(composerQueueModifier(modifiers, composerBindings.queueKeys)),
    // Up on the first line, Down on the last line: the prompt history (UI-361, UI-362).
    onKey: history.onKey,
    // `Ctrl-p` / `Ctrl-n` walk the prompt history at the first / last line (UI-760).
    onLineStep: history.step,
  });

  const actions = useThreadActions();
  const reportError = useReportError();
  const readKey = useMemo(() => threadReadsKey(threadId), [threadId]);
  const [reads, setReads] = useWindowState(readKey);
  const workspaceId = summary?.workspaceId;
  const [changing] = useWindowState(MODEL_CHANGING);
  const switching = changing.includes(threadId);
  const canSend = useCanSendPrompt();
  const blank = isBlank(draft);
  const disabled = !canSend || switching || reads.length > 0 || blank;
  useResumeTyping(threadId, inputRef, blank && !keyless);
  const delivery = useDelivery(threadId, blank);
  const watchEcho = useSentEcho(inputRef, threadId, useCoarsePointer());
  const attach = useCallback(
    (files: readonly File[]) => {
      if (files.length === 0) return;
      trackRead(setReads, attachFiles(host, workspaceId, files, setDraft, reportError));
    },
    [host, workspaceId, setDraft, reportError, setReads],
  );
  /** Runs the omfp equivalent of omp's `/name` (UI-976). */
  const routeSlash = (name: string, route: SlashRoute) => {
    switch (route.type) {
      case "command":
        if (!host.commands.run(route.id, route.args)) {
          reportError(text.slash.unavailable(name));
        }
        return;
      case "fork":
        void actions.fork(threadId);
        return;
    }
  };

  const send = (chosen: SendMode) => {
    if (
      disabled ||
      // Two event handlers can observe one render. Take the window's current draft only once.
      host.window.get(draftKey(threadId)) !== draft ||
      host.window.get(readKey).length > 0 ||
      !canSendPrompt(host) ||
      host.window.get(MODEL_CHANGING).includes(threadId)
    ) {
      return;
    }
    if (isShellWithFiles(draft)) {
      reportError(text.shellFiles);
      return;
    }
    const message = promptText(draft);
    // omp's TUI-only commands are routed to omfp's equivalents or refused, never sent (UI-976, UI-977).
    const slash = slashAction(routes ? message : "", commands);
    if (slash.type === "refuse") {
      reportError(slash.message);
      return;
    }
    history.end();
    word.dismiss();
    setDraft(EMPTY_DRAFT);
    watchEcho(draft.text);
    if (slash.type === "route") {
      routeSlash(slash.name, slash.route);
      return;
    }
    const images = draft.images;
    const queued = behavior(chosen);
    const id = crypto.randomUUID();
    const settle = trackPrompt(host.window, threadId, id, draft);
    const ran = /^!!?\s*\S/.test(message) ? { key: `shell/${crypto.randomUUID()}`, command: message } : undefined;
    if (ran !== undefined) {
      setShell(ran);
    } else {
      delivery.begin();
    }
    const landed =
      ran === undefined
        ? trackPending(host, threadId, { id, text: message, images, queued: queued !== undefined })
        : undefined;
    const ended = (reply: "accepted" | "handled" | "refused" | "unknown") => {
      const result = landed?.(reply) ?? reply;
      settle(result === "handled" ? "accepted" : result);
      if (ran === undefined) delivery.finish(result === "accepted" || result === "handled");
      else setShell((current) => (current === ran ? undefined : current));
      return result;
    };
    call("thread.prompt", {
      threadId,
      text: message,
      ...(images.length === 0 ? {} : { images: [...images] }),
      ...(queued === undefined ? {} : { behavior: queued }),
    }).then(
      ({ agentInvoked }) => {
        ended(agentInvoked ? "accepted" : "handled");
        if (queued !== undefined) {
          announce(strings.chat.announce.queued);
        }
      },
      (error: unknown) => {
        const unknown = mayHaveRun(error);
        // The conversation already has it: only the reply was lost (UI-2094).
        if (ended(unknown ? "unknown" : "refused") === "accepted") return;
        // Why it failed, back in the draft (UI-1080); a command omp refused says which. An answer that was lost or
        // never came is no refusal: the message may have been sent (UI-1727).
        const why = errorMessage(error);
        if (unknown) {
          reportError(text.maybeSent(why));
        } else {
          reportError(slash.command === undefined ? text.notSent(why) : text.slash.failed(slash.command, why));
        }
      },
    );
  };
  const { abort, aborting } = useThreadAbort(threadId, abortable);
  // The action bar gets one stable function that sends the latest draft.
  const latestSend = useRef(send);
  latestSend.current = send;
  const sendLatest = useCallback((chosen: SendMode) => latestSend.current(chosen), []);
  // Esc: Insert → View (UI-095), on the conversation; without one, where the view was focused last.
  const leave = () => {
    const input = inputRef.current;
    input?.blur();
    const transcript = nearestTranscript(input);
    if (transcript === undefined) {
      host.commands.run("view.focus");
    } else {
      transcript.focus();
    }
  };

  /** `Ctrl-C` (UI-063): clears a non-empty draft, kept for `u`; aborts an empty one (or on a second press within
   * {@link INTERRUPT_WINDOW_MS}) without putting the queued texts back. */
  const interrupt = () => {
    const now = clock.now();
    const current = host.window.get(draftKey(threadId));
    if (interruptAction(current, now, lastInterrupt.current) === "clear") {
      lastInterrupt.current = now;
      setCleared(current);
      setDraft(EMPTY_DRAFT);
      setInterruptHint(true);
      announce(strings.chat.announce.draftCleared);
      return;
    }
    lastInterrupt.current = undefined;
    setInterruptHint(false);
    if (abortable) {
      call("thread.abort", { threadId }).then(
        () => announce(strings.chat.announce.aborted),
        () => announce(strings.chat.announce.abortFailed),
      );
    }
  };
  useEffect(() => {
    if (!interruptHint) {
      return undefined;
    }
    return clock.every(INTERRUPT_WINDOW_MS / 4, () => {
      const since = lastInterrupt.current;
      if (since === undefined || clock.now() - since > INTERRUPT_WINDOW_MS) {
        setInterruptHint(false);
      }
    });
  }, [clock, interruptHint]);

  useFocusCommands(inputRef, leave);
  useComposerCommands(inputRef, draftKey(threadId), pastes.onChange, send, busy, touch, false);
  useCommand({ id: "composer.interrupt", title: text.interruptCommand, scope: "composer", run: interrupt });
  useCommand({
    id: "composer.restore",
    title: text.restoreCommand,
    enabled: () => cleared !== undefined,
    run: () => {
      if (cleared !== undefined) {
        setDraft((previous) => restoreCleared(previous, cleared));
        setCleared(undefined);
      }
    },
  });

  const { onPaste, onDrop } = fileInput(attach, pastes.onPaste);
  const placeholder =
    layout === "mobile"
      ? text.label
      : busy
        ? keyless
          ? text.placeholderBusyTouch
          : text.placeholderBusy
        : text.placeholderIdle;

  return (
    <form
      ref={box}
      className="omfp-composer"
      data-testid="composer"
      data-busy={busy}
      data-touch={touch || undefined}
      data-phone={layout === "mobile" || undefined}
      data-tight={tight || undefined}
      {...{ [SCOPE_ATTRIBUTE]: "composer" }}
      onSelect={onSelect}
      onSubmit={(event) => {
        event.preventDefault();
        send(mode);
      }}
      onDragOver={(event) => event.preventDefault()}
      onDrop={onDrop}
      onKeyDownCapture={(event) => keyDown(event, { busy, send, leave })}
      onKeyUpCapture={(event) => setQueueHeld(composerQueueModifier(modifiersOf(event), composerBindings.queueKeys))}
    >
      {destination && (
        <div className="omfp-account omfp-composer__destination" data-testid="composer-account">
          <div>
            <strong>{strings.shell.header.profileTitle(destination)}</strong>{" "}
            {strings.shell.header.profileLocation(destination)}
          </div>{" "}
          <PhoneAccess profile={destination} threadId={threadId} />
        </div>
      )}
      <SendStatus
        waiting={delivery.pending}
        reminder={checkThread ? text.checkThread : undefined}
        notice={
          switching
            ? text.switching
            : reads.length > 0
              ? text.reading
              : !canSend && !blank
                ? text.unavailable
                : undefined
        }
        sent={delivery.sent}
      />
      {row !== undefined && (
        <ActivityRow
          threadId={threadId}
          activityKey={row.key}
          kind={row.kind}
          label={row.label}
          short={keyless || tight}
          abortDisabled={aborting}
          onAbort={abort}
        />
      )}
      <KitComposer mode={insert ? "insert" : "normal"}>
        {field({
          keys: composerAriaKeys(
            composerBindings.sendKeys,
            composerBindings.queueKeys,
            composerBindings.newlineKeys,
            true,
          ),
          placeholder,
          onPaste,
          onImages: attach,
          onBlur: () => setQueueHeld(false),
        })}
        <ComposerActions
          threadId={threadId}
          abortable={abortable}
          showAbort={activityKey === undefined}
          abortDisabled={aborting}
          keyless={keyless}
          tight={tight}
          interruptHint={interruptHint}
          canRestore={cleared !== undefined}
          mode={mode}
          other={other}
          onAbort={abort}
          onSend={sendLatest}
          onAttach={attach}
          sendDisabled={disabled}
          sendKeys={composerBindings.sendKeys}
          queueKeys={composerBindings.queueKeys}
          newlineKey={preferredNewlineKey(composerBindings.newlineKeys)}
        />
      </KitComposer>
    </form>
  );
});

/** The header command lives in the mode line on a phone. A custom layout may omit it (UI-1770). */
function PhoneAccess({ profile, threadId }: { profile: HarnessIdentity; threadId: string }) {
  const { commands } = useHost();
  const available = useSyncExternalStore(
    useCallback((changed: () => void) => commands.subscribe(changed), [commands]),
    () => commands.resolve("thread.access", [], [threadId]) !== undefined,
  );
  const label = strings.shell.header.profileAccess(profile);
  if (!available) return <Badge tone={profile.access === "full" ? "warning" : "default"}>{label}</Badge>;
  return (
    <Button
      type="button"
      size="sm"
      aria-haspopup="dialog"
      aria-label={`${strings.shell.handoff.access} · ${label}`}
      data-access={profile.access}
      data-testid="phone-access"
      onPress={() => commands.run("thread.access", [threadId])}
    >
      {label}
      <Icon name="chevron-down" />
    </Button>
  );
}

/** The current turn's compact, non-announcing status immediately over the text box (UI-1274). */
function ActivityRow({
  threadId,
  activityKey,
  kind,
  label,
  short,
  abortDisabled = false,
  onAbort,
}: {
  threadId: string;
  activityKey: string;
  kind: ThreadActivity["kind"];
  label: string;
  short: boolean;
  abortDisabled?: boolean;
  onAbort: () => void;
}) {
  const elapsed = useObservedElapsed(`activity/${threadId}/${activityKey}`, true) ?? 0;
  return (
    <div className="omfp-composer__activity" data-testid="composer-activity" data-kind={kind}>
      {kind === "awaiting" ? (
        <StateMark state="awaiting" label={text.activity.awaiting} />
      ) : (
        <StateMark state="running" label={text.activity.running} />
      )}
      <span className="omfp-composer__activity-duration" data-testid="activity-duration">
        {formatDuration(elapsed)}
      </span>
      <span className="omfp-composer__activity-separator" aria-hidden="true">
        ·
      </span>
      <div className="omfp-composer__activity-preview">
        <span className="omfp-composer__activity-label" data-testid="activity-label">
          {label}
        </span>
      </div>
      <AbortButton short={short} disabled={abortDisabled} className="omfp-composer__activity-abort" onPress={onAbort} />
    </div>
  );
}

/** Abort (UI-063): an icon in a short composer (UI-1273, UI-481), else a labelled button. */
function AbortButton({
  short,
  disabled = false,
  ...props
}: {
  short: boolean;
  disabled?: boolean;
  className?: string;
  onPress: () => void;
}) {
  return short ? (
    <IconButton
      {...props}
      variant="danger"
      label={text.abort}
      icon={<Icon name="square" />}
      data-testid="abort"
      isDisabled={disabled}
    />
  ) : (
    <Button
      {...props}
      variant="danger"
      size="sm"
      icon={<Icon name="square" />}
      data-testid="abort"
      isDisabled={disabled}
    >
      {text.abort}
    </Button>
  );
}

/** Narrower than this (in `rem`) the composer is tight: the busy actions with their long labels would not fit on one
 * row (UI-481). */
const TIGHT_BELOW_REM = 34;

/**
 * The hints and buttons under the input; memoized with stable callbacks, so typing does not render them. The
 * actions in one order at the bar's end, the primary last (UI-480): attach, mic, Abort, the other send mode,
 * then the send button. Without keys (a touch screen, a phone: UI-1273) and in a tight composer (UI-481) the mic and
 * Abort are icons and the send buttons have short labels; only without keys does it drop the key hints and chips.
 */
const ComposerActions = memo(function ComposerActions({
  threadId,
  abortable,
  showAbort,
  abortDisabled = false,
  keyless,
  tight,
  interruptHint,
  canRestore,
  mode,
  other,
  onAbort,
  onSend,
  onAttach,
  sendDisabled,
  sendKeys,
  queueKeys: queueKeyList,
  newlineKey,
}: {
  threadId: string;
  abortable: boolean;
  showAbort: boolean;
  abortDisabled?: boolean;
  keyless: boolean;
  tight: boolean;
  interruptHint: boolean;
  canRestore: boolean;
  mode: SendMode;
  other: SendMode | undefined;
  onAbort: () => void;
  onSend: (mode: SendMode) => void;
  onAttach: (files: readonly File[]) => void;
  sendDisabled: boolean;
  sendKeys?: readonly string[] | undefined;
  queueKeys?: readonly string[] | undefined;
  newlineKey: string;
}) {
  const short = keyless || tight;
  const labels = short ? text.sendShort : text.send;
  const live = useSupports("thread.steer", threadId);
  const summary = useThreadSummary(threadId);
  const label = (item: SendMode) => (item === "steer" && !live ? (short ? text.nextShort : text.next) : labels[item]);
  return (
    <ComposerBar
      lead={summary && <ThreadSwitcher summary={summary} />}
      hints={
        keyless ? undefined : (
          <KeyHints
            abortable={abortable}
            interruptHint={interruptHint}
            canRestore={canRestore}
            newlineKey={newlineKey}
          />
        )
      }
    >
      <AttachmentPicker onFiles={onAttach} />
      <PartButtons threadId={threadId} />
      {showAbort && abortable && <AbortButton short={short} disabled={abortDisabled} onPress={onAbort} />}
      {other !== undefined && (
        <Button
          size="sm"
          kbd={keyless ? undefined : sendKey(other, sendKeys, queueKeyList)}
          data-testid="send-alternative"
          data-mode={other}
          isDisabled={sendDisabled}
          onPress={() => onSend(other)}
        >
          {label(other)}
        </Button>
      )}
      <Button
        type="submit"
        variant={sendDisabled ? "secondary" : "primary"}
        size="sm"
        icon={<Icon name="arrow-up" />}
        kbd={keyless ? undefined : sendKey(mode, sendKeys, queueKeyList)}
        data-testid="send"
        data-mode={mode}
        isDisabled={sendDisabled}
      >
        {label(mode)}
      </Button>
    </ComposerBar>
  );
});

/** The composer parts' buttons follow the thread's state themselves, so thread events render them alone. */
function PartButtons({ threadId }: { threadId: string }) {
  const view = useThread(threadId);
  const parts = useComposerParts(useHost().composer);
  return view === undefined
    ? null
    : parts.map((part) =>
        part.Button === undefined ? null : <part.Button key={part.id} threadId={threadId} state={view.state} />,
      );
}
