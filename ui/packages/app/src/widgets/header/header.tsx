/**
 * `omfp:header`, the selected thread's header (UI-030, UI-202): one row with the title (rename in place), the process
 * state, `N in background` while background work runs (UI-274), a tools mark for a thread with a tool list (UI-1241), the model as a brain button (its list ends with a login) and a `⋯` popover holding the rest: rename,
 * stop/restart, archive/unarchive/immediate delete (UI-026), the thinking level, context usage and session cost. For
 * the draft thread (UI-023, UI-1763, UI-1766, UI-1976): its placeholder title, Pi model and account with its sign-in source,
 * including discovery in progress. Return to a message in progress as soon as the user chooses the model (UI-1972).
 * Saved access opens a linked chat for review, never a permission change in place (UI-1769, UI-1770).
 * When omp has no model it can use — its start failed saying so, or it lists no
 * model — it offers Log in (UI-388). A forked thread says where it comes from (UI-664). When a failed start's saved
 * model is not among the usable ones, it says so and offers them and Log in; only a pick changes it (UI-751).
 */

import type { HarnessIdentity, ThreadSummary } from "@omfp/protocol";
import {
  Button,
  ChatHeader,
  ChatTitle,
  Chip,
  DialogTrigger,
  Focusable,
  Icon,
  IconButton,
  type Key,
  Meter,
  ModeButton,
  PopoverDialog,
  Select,
  StateBadge,
  TextField,
  Tooltip,
  TooltipTrigger,
} from "omfp/kit";
import {
  AUTH_REVISION,
  compactionsEnded,
  costLabel,
  DRAFT_CREATING,
  DRAFT_THREAD,
  type DraftThread,
  decodeHarnesses,
  decodeModels,
  decodeSession,
  decodeThinkingLevels,
  defaultHarness,
  draftKey,
  FOCUS_COMPOSER,
  FRAME_LAYOUT,
  forkLineage,
  type HeaderView,
  headerView,
  isBlank,
  MODEL_CHANGING,
  modelOption,
  NO_DEFAULT_ACCOUNT,
  NO_DETAILS,
  RENAMING_THREAD,
  REVEAL_WIDGET,
  requestLogin,
  type SdkClient,
  SELECTED_THREAD,
  savedModel,
  searchModels,
  splitModel,
  statusLabel,
  strings,
  supports,
  type ThreadDetails,
  type ThreadStatus,
  threadJob,
  threadLaunchPath,
  threadMark,
  threadTools,
  undecided,
  useBackgroundBadge,
  useCall,
  useCommand,
  useConversationActions,
  useHost,
  useReportError,
  useSnapshot,
  useSupports,
  useThreadActions,
  useThreadCost,
  useThreadSummary,
  useThreads,
  useUrlActions,
  useWindowState,
  type WidgetProps,
} from "omfp/sdk";
import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";

import { HandoffDialog } from "./handoff.tsx";

const text = strings.shell.header;

/** Default reasoning levels offered before a native worker has started (draft or stopped thread). */
const NATIVE_THINKING_LEVELS: Readonly<Record<HarnessIdentity["kind"], readonly string[]>> = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["low", "medium", "high", "xhigh", "max"],
  antigravity: ["low", "medium", "high", "xhigh"],
};

export function HeaderWidget(_props: WidgetProps): ReactNode {
  const [selected] = useWindowState(SELECTED_THREAD);
  const [draft] = useWindowState(DRAFT_THREAD);
  const [layout] = useWindowState(FRAME_LAYOUT);
  const summary = useThreadSummary(selected);
  // On a phone the mode line carries the thread's (or draft's) title and compact controls (UI-419, UI-1984).
  if (layout === "mobile") {
    return null;
  }
  if (selected === undefined && draft !== undefined) {
    return <DraftHeader draft={draft} />;
  }
  if (summary === undefined) {
    return (
      <ChatHeader className="omfp-thread-header" data-testid="thread-header" data-empty="true">
        <p className="omfp-thread-header__empty" data-testid="header-empty">
          {text.noThread}
        </p>
      </ChatHeader>
    );
  }
  return <ThreadHeader key={summary.id} summary={summary} />;
}

/** Compact draft model + account controls rendered inline in the phone's single top mode bar (UI-1984). */
export function DraftModeControls({ draft }: { draft: DraftThread }): ReactNode {
  const [, setDraft] = useWindowState(DRAFT_THREAD);
  const pi = useSupports("threads.create");
  const supported = useSnapshot((s) => s.methods?.has("harnesses.list") === true && s.methods.has("harnesses.create"));
  const [creating] = useWindowState(DRAFT_CREATING);
  return (
    <span className="omfp-draft-controls" data-testid="draft-mode-controls">
      {pi && draft.harness === undefined && (
        <DraftModel
          model={draft.model}
          creating={creating}
          select={(model) =>
            setDraft((current) => (current && !current.harness ? { workspaceId: current.workspaceId, model } : current))
          }
        />
      )}
      <DraftThinking draft={draft} creating={creating} />
      {(supported || draft.harness) && (
        <ProfilePicker key={draft.workspaceId} draft={draft} creating={creating} supported={supported} pi={pi} />
      )}
    </span>
  );
}

function DraftHeader({ draft }: { draft: DraftThread }): ReactNode {
  const [, setDraft] = useWindowState(DRAFT_THREAD);
  const pi = useSupports("threads.create");
  const supported = useSnapshot((s) => s.methods?.has("harnesses.list") === true && s.methods.has("harnesses.create"));
  // The thread is created with the model chosen so far: no change while `threads.create` is on its way (UI-023).
  const [creating] = useWindowState(DRAFT_CREATING);
  return (
    <ChatHeader className="omfp-thread-header" data-testid="thread-header" data-draft="true">
      <ChatTitle data-testid="thread-title" placeholder>
        {strings.shell.untitled}
      </ChatTitle>
      {pi && draft.harness === undefined && (
        <DraftModel
          model={draft.model}
          creating={creating}
          select={(model) =>
            setDraft((current) => (current && !current.harness ? { workspaceId: current.workspaceId, model } : current))
          }
        />
      )}
      <DraftThinking draft={draft} creating={creating} />
      {/* Keep the account picker at the row's end as the model button changes to Pi login (UI-1766). */}
      {(supported || draft.harness) && (
        <ProfilePicker key={draft.workspaceId} draft={draft} creating={creating} supported={supported} pi={pi} />
      )}
    </ChatHeader>
  );
}

/** The effort a native draft's first message runs with (UI-2051). */
function DraftThinking({ draft, creating }: { draft: DraftThread; creating: boolean }) {
  const [, setDraft] = useWindowState(DRAFT_THREAD);
  if (draft.harness === undefined) return null;
  return (
    <Select
      label={text.thinking}
      hideLabel
      placeholder={text.thinkingPlaceholder}
      data-testid="draft-thinking-select"
      className="omfp-draft-thinking"
      isDisabled={creating}
      items={NATIVE_THINKING_LEVELS[draft.harness.identity.kind].map((level) => ({ id: level, label: level }))}
      selectedKey={draft.thinkingLevel ?? null}
      onSelectionChange={(key) => {
        if (key === null) return;
        setDraft((current) =>
          current?.workspaceId === draft.workspaceId && current.harness
            ? { ...current, thinkingLevel: String(key) }
            : current,
        );
      }}
    />
  );
}

function DraftModel({
  model,
  creating,
  select,
}: {
  model: string | undefined;
  creating: boolean;
  select: (model: string) => void;
}) {
  const [details] = useThreadDetails(undefined, undefined);
  return (
    <ModelPicker
      model={model}
      models={details.models.map(modelOption)}
      noModels={details.modelsLoaded && details.models.length === 0}
      disabled={creating}
      onSelectionChange={(key) => {
        if (key !== null) select(String(key));
      }}
    />
  );
}

function ProfilePicker({
  draft,
  creating,
  supported,
  pi,
}: {
  draft: DraftThread;
  creating: boolean;
  supported: boolean;
  pi: boolean;
}) {
  const [, setDraft] = useWindowState(DRAFT_THREAD);
  const { workspaceId, harness } = draft;
  const { data, error, refreshing, refresh } = useCall("harnesses.list", supported ? { workspaceId } : null);
  const catalog = decodeHarnesses(data);
  const profiles = catalog?.profiles ?? [];
  const stale = harness !== undefined && !profiles.some((p) => p.offer === harness.offer);
  const loading = refreshing && data === undefined;
  const failed = !loading && (error !== undefined || (data !== undefined && !catalog));
  const empty = catalog !== undefined && !profiles.length && !failed;
  const [open, setOpen] = useState(false);
  const preset = defaultHarness(catalog);
  const [, setNoDefault] = useWindowState(NO_DEFAULT_ACCOUNT);
  const none = catalog !== undefined && !failed && preset === undefined;
  useEffect(() => setNoDefault(none ? workspaceId : undefined), [none, workspaceId, setNoDefault]);
  // A new draft takes the composer's focus, so an open menu keeps its place until it closes (UI-2050).
  useEffect(() => {
    if (preset === undefined || open || creating || !undecided(draft)) return;
    setDraft((current) => (current === draft ? { workspaceId, harness: preset } : current));
  }, [preset, open, creating, draft, workspaceId, setDraft]);
  return (
    <Select
      label={text.profile}
      hideLabel
      data-testid="harness-select"
      wrapOptions
      className="omfp-thread-header__profile"
      isDisabled={creating || (!pi && !supported)}
      items={[
        ...(pi ? [{ id: "pi", label: text.pi, meta: text.piSignIn }] : []),
        ...(loading ? [{ id: "loading", label: text.loadingAccounts, isDisabled: true }] : []),
        ...(failed ? [{ id: "unavailable", label: text.profileError, isDisabled: true }] : []),
        ...(empty ? [{ id: "empty", label: text.noProfiles, meta: text.setupProfiles, isDisabled: true }] : []),
        ...(stale
          ? [
              {
                id: harness.offer,
                label: text.profileName(harness.identity),
                meta: text.staleProfile,
                isDisabled: true,
              },
            ]
          : []),
        ...profiles.map((p) => ({
          id: p.offer,
          label: text.profileName(p.identity),
          meta: text.profileInfo(p.identity),
        })),
      ]}
      placeholder={text.chooseAccount}
      selectedKey={harness?.offer ?? (pi ? "pi" : null)}
      onOpenChange={(open) => {
        setOpen(open);
        if (open && supported && !refreshing) refresh();
      }}
      onSelectionChange={(key) => {
        const selected = profiles.find((profile) => profile.offer === key);
        if (!(pi && key === "pi") && !selected) return;
        setDraft((current) =>
          current?.workspaceId !== workspaceId
            ? current
            : selected
              ? {
                  workspaceId,
                  harness: selected,
                  ...(current.harness &&
                  current.thinkingLevel !== undefined &&
                  NATIVE_THINKING_LEVELS[selected.identity.kind].includes(current.thinkingLevel)
                    ? { thinkingLevel: current.thinkingLevel }
                    : {}),
                }
              : { workspaceId, pi: true },
        );
      }}
    />
  );
}

function ProfileChip({ profile, open }: { profile: HarnessIdentity; open: (() => void) | undefined }) {
  const name = text.profileName(profile);
  const title = `${name} · ${text.profileInfo(profile)}`;
  if (open)
    return (
      <Button
        size="sm"
        className="omfp-thread-header__profile"
        data-testid="header-access"
        data-access={profile.access}
        aria-haspopup="dialog"
        aria-label={`${strings.shell.handoff.access} · ${name}`}
        onPress={open}
      >
        <span
          data-testid="harness-account"
          className="omfp-thread-header__binding"
          title={`${title} · ${strings.shell.handoff.access}`}
        >
          <span>{text.profileIdentity(profile)}</span>
          <strong> · {text.profileAccess(profile)}</strong>
        </span>
        <Icon name="chevron-down" />
      </Button>
    );
  return (
    <Chip
      className="omfp-thread-header__profile"
      data-testid="harness-account"
      {...(profile.access === "full" && { tone: "warning" as const })}
      title={title}
    >
      {name}
    </Chip>
  );
}

/** Keep the same action registered while the phone hides the mode line for the command prompt.
 * A button from a different thread cannot target this chat. No account is chosen by a command. */
function useContinuation(summary: ThreadSummary) {
  const supported = useSupports("harnesses.handoff");
  const [handoff, setHandoff] = useState<string>();
  const open = () => setHandoff(summary.id);
  useCommand({
    id: "thread.access",
    aliases: ["access"],
    title: strings.shell.handoff.access,
    enabled: (args) =>
      supported && !!summary.harness && (!args?.length || (args.length === 1 && args[0] === summary.id)),
    run: open,
  });
  return {
    open: supported ? open : undefined,
    dialog:
      supported && handoff === summary.id ? (
        <HandoffDialog key={summary.id} source={summary} close={() => setHandoff(undefined)} />
      ) : null,
  };
}

/** The header of a thread. It does not read the reducer state, so a streamed delta does not render it again: only
 * {@link SessionCost} follows the thread's events (UI-191). */
function ThreadHeader({ summary }: { summary: ThreadSummary }): ReactNode {
  const [view, refreshSession] = useHeaderView(summary);
  const continuation = useContinuation(summary);
  const [modelOpen, setModelOpen] = useState(false);
  usePickModel(summary.id, view, () => setModelOpen(true));
  return (
    <ChatHeader
      className="omfp-thread-header"
      data-testid="thread-header"
      data-thread-id={summary.id}
      data-omfp-scope="header"
    >
      <Title threadId={summary.id} view={view} />
      <HeaderState status={view.status} failure={view.failure} />
      {/* Only while background work runs: the one way to it now that the default view has no Background tab. */}
      <BackgroundBadge threadId={summary.id} />
      {summary.harness && <ProfileChip profile={summary.harness} open={continuation.open} />}
      {summary.harness && (
        <ThinkingSelect
          threadId={summary.id}
          view={view}
          {...(summary.process.state === "running"
            ? {}
            : { fallbackLevels: NATIVE_THINKING_LEVELS[summary.harness.kind] })}
          onChanged={refreshSession}
        />
      )}
      <ModelSelect
        threadId={summary.id}
        view={view}
        onChanged={refreshSession}
        isOpen={modelOpen}
        onOpenChange={setModelOpen}
      />
      <More
        threadId={summary.id}
        summary={summary}
        view={view}
        onChanged={refreshSession}
        continuation={continuation}
        thinkingInHeader={summary.harness !== undefined}
      />
    </ChatHeader>
  );
}

/**
 * The thread's `⋯` in a phone's mode line (UI-419), where the chat header gives way: the header's popover (UI-202)
 * with the model selector in it. `thread.pickModel` opens the popover with the model list. It stays mounted
 * while the `:` line hides the button (`shown` false), so `:model` stays registered there and opens the popover once
 * the line closes.
 */
export function ThreadMoreButton({ summary, shown }: { summary: ThreadSummary; shown: boolean }): ReactNode {
  const [view, refreshSession] = useHeaderView(summary);
  const continuation = useContinuation(summary);
  const [moreOpen, setMoreOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  usePickModel(summary.id, view, () => {
    setMoreOpen(true);
    setModelOpen(true);
  });
  if (!shown) {
    return null;
  }
  return (
    <More
      continuation={continuation}
      threadId={summary.id}
      summary={summary}
      view={view}
      onChanged={refreshSession}
      trigger={<ModeButton label={text.more} icon="ellipsis" data-testid="header-more" />}
      model={
        <ModelSelect
          threadId={summary.id}
          view={view}
          onChanged={refreshSession}
          isOpen={modelOpen}
          onOpenChange={setModelOpen}
        />
      }
      isOpen={moreOpen}
      onOpenChange={setMoreOpen}
    />
  );
}

/**
 * A phone's rename (UI-419): while the thread is being renamed (`Space r`, `:rename`, the `⋯` popover's Rename) the
 * mode line shows this editor in place of its title, as the header's title does elsewhere; `null` otherwise.
 */
export function ThreadRename({ summary }: { summary: ThreadSummary }): ReactNode {
  const [renaming, setRenaming] = useWindowState(RENAMING_THREAD);
  const actions = useThreadActions();
  if (renaming !== summary.id) {
    return null;
  }
  const untitled = summary.titleSource === "placeholder" || summary.title.trim() === "";
  return (
    <InlineEditor
      testid="rename-form"
      inputTestId="title-input"
      label={text.renameLabel}
      initial={untitled ? "" : summary.title}
      onSave={(value) => {
        setRenaming(undefined);
        if (value !== "") {
          void actions.rename(summary.id, value);
        }
      }}
      onCancel={() => setRenaming(undefined)}
    />
  );
}

/** The header's view of the thread (UI-202) and the function refreshing its session after a model or thinking change. */
function useHeaderView(summary: ThreadSummary): [HeaderView, () => void] {
  const [details, refreshSession] = useThreadDetails(summary.id, summary.process.state);
  return [headerView(summary, details), refreshSession];
}

/** The model picker also serves Pi drafts, which have no thread id yet. Only Pi can use a provider login. */
function usePiLogin(threadId?: string): boolean {
  const offered = useSupports("auth.login");
  const pi = useSnapshot(({ index }) => {
    if (threadId === undefined) return true;
    const thread = index.threads.get(threadId);
    return thread !== undefined && !thread.harness;
  });
  return offered && pi;
}

/** `thread.pickModel` (`:model`, omp's `/model`, UI-980) opens the list or, for Pi with no models, the provider picker. */
function usePickModel(threadId: string, view: HeaderView, open: () => void): void {
  const host = useHost();
  const canLogIn = usePiLogin(threadId);
  useCommand({
    id: "thread.pickModel",
    title: strings.shell.commands.pickModel,
    aliases: ["model"],
    enabled: () =>
      (!view.noModels || canLogIn) &&
      supports(host, "thread.set_model", threadId) &&
      supports(host, "thread.models", threadId),
    run: () => {
      if (view.noModels) {
        if (canLogIn) requestLogin(host);
      } else {
        open();
      }
    },
  });
}

/**
 * The header's `⋯` (UI-482): a popover with why the process failed, the saved model it could not use, rename, stop or
 * restart, archive and delete, copying and exporting the conversation (UI-793), compacting the
 * context with an optional focus (UI-912), the thinking level, the fork and job lineage, context usage and cost, and
 * in a phone's mode line the model (UI-419). An action closes it.
 */
function More({
  threadId,
  summary,
  continuation,
  view,
  onChanged,
  trigger,
  model,
  thinkingInHeader = false,
  isOpen,
  onOpenChange,
}: SessionProps & {
  summary: ThreadSummary;
  continuation: ReturnType<typeof useContinuation>;
  /** The button opening it; the header's bordered `⋯` by default. */
  trigger?: ReactNode;
  /** The model selector, where nothing beside the popover shows it. */
  model?: ReactNode;
  /** Thinking selector already sits in the desktop header row (native threads). */
  thinkingInHeader?: boolean;
  /** Open, when the caller controls it (`thread.pickModel`). */
  isOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}): ReactNode {
  const [, setRenaming] = useWindowState(RENAMING_THREAD);
  const { open, dialog } = continuation;
  if (dialog) return dialog;
  const menu = (
    <DialogTrigger
      {...(isOpen === undefined ? {} : { isOpen })}
      {...(onOpenChange === undefined ? {} : { onOpenChange })}
    >
      {trigger ?? (
        <IconButton variant="secondary" label={text.more} icon={<Icon name="ellipsis" />} data-testid="header-more" />
      )}
      <PopoverDialog title={text.moreTitle} className="omfp-thread-header__more" data-testid="header-more-dialog">
        {({ close }) => (
          <>
            {view.failure !== undefined && (
              <p className="omfp-thread-header__failure" data-testid="thread-failure">
                {view.failure}
              </p>
            )}
            <UnavailableModel view={view} />
            <div className="omfp-thread-header__actions">
              <Button
                size="sm"
                icon={<Icon name="pencil" />}
                data-testid="rename-thread"
                onPress={() => {
                  close();
                  setRenaming(threadId);
                }}
              >
                {text.rename}
              </Button>
              {!summary.swarmId && <ProcessAction threadId={threadId} view={view} onDone={close} />}
            </div>
            <Lifecycle threadId={threadId} archived={view.archived} onDone={close} />
            <ConversationActions threadId={threadId} onDone={close} />
            {open && (
              <Button
                size="sm"
                data-testid="handoff-open"
                onPress={() => {
                  close();
                  open();
                }}
              >
                {strings.shell.handoff.title}
              </Button>
            )}
            {!view.archived && <Compaction threadId={threadId} onDone={close} />}
            {model}
            {!thinkingInHeader && (
              <ThinkingSelect
                threadId={threadId}
                view={view}
                {...(summary.harness === undefined || summary.process.state === "running"
                  ? {}
                  : { fallbackLevels: NATIVE_THINKING_LEVELS[summary.harness.kind] })}
                onChanged={onChanged}
              />
            )}
            {summary.harness ? (
              <p className="omfp-account" data-testid="harness-account" data-access={summary.harness.access}>
                <strong>{text.profileName(summary.harness)}</strong> {text.profileInfo(summary.harness)}
              </p>
            ) : (
              <ApprovalsChip view={view} />
            )}
            <ToolsChip summary={summary} />
            <Chips summary={summary} onDone={close} />
            <div className="omfp-thread-header__actions">
              <Usage threadId={threadId} view={view} />
            </div>
          </>
        )}
      </PopoverDialog>
    </DialogTrigger>
  );
  return menu;
}

/** Reads thread details while running, otherwise the usable models without starting a thread (shared by the window,
 * {@link usableModels}); after a failed start, the model it resumes with (`thread.session`, UI-751). Login/logout
 * changes refresh either list; the session (model, thinking and context usage) is read again whenever the thread
 * settles or starts working and whenever a compaction ends (UI-030); the function refreshes it after a model or
 * thinking change. */
function useThreadDetails(
  threadId: string | undefined,
  process: ThreadSummary["process"]["state"] | undefined,
): [ThreadDetails, () => void] {
  const host = useHost();
  const call = useCall();
  const [details, setDetails] = useState<ThreadDetails>(NO_DETAILS);
  const [saved, setSaved] = useState<string | undefined>(undefined);
  const [authRevision] = useWindowState(AUTH_REVISION);
  // The daemon's count of usable models (PRT-141) follows the logins of every window.
  const modelsOffered = useSupports("thread.models", threadId);
  const levelsOffered = useSupports("thread.thinking_levels", threadId);
  const usableCount = useSnapshot((snapshot) => snapshot.index.models);
  const report = useReportError();
  const running = process === "running";
  const failed = process === "failed";
  const settled = useSnapshot((snapshot) =>
    threadId === undefined ? undefined : snapshot.index.threads.get(threadId)?.settled,
  );
  const compactions = useSnapshot((snapshot) => {
    const notices = threadId === undefined ? undefined : snapshot.threads.get(threadId)?.state.notices;
    return notices === undefined ? 0 : compactionsEnded(notices);
  });
  useEffect(() => {
    // Read again on every login or logout.
    let live = true;
    const request =
      running && threadId !== undefined
        ? fetchDetails(call, threadId, modelsOffered, levelsOffered)
        : !modelsOffered
          ? Promise.resolve(NO_DETAILS)
          : usableModels(host, call, `${authRevision}:${usableCount}`).then((models) => ({
              ...NO_DETAILS,
              models,
              modelsLoaded: true,
            }));
    void request.then(
      (fetched) => {
        if (live) {
          setDetails((previous) => ({ ...fetched, session: previous.session }));
        }
      },
      (error: unknown) => {
        if (live) {
          report(error);
        }
      },
    );
    return () => {
      live = false;
    };
  }, [host, call, threadId, running, authRevision, usableCount, report, modelsOffered, levelsOffered]);
  useEffect(() => {
    // Read again on every login or logout, turn boundary and compaction: omp sends no event with the context usage.
    // Stopped native threads also read their saved thinking level without starting a worker.
    void authRevision;
    void settled;
    void compactions;
    if (threadId === undefined || (!running && !(levelsOffered && !modelsOffered))) {
      return;
    }
    let live = true;
    call("thread.state", { threadId }).then(
      (session) => {
        if (live) {
          setDetails((previous) => ({ ...previous, session: decodeSession(session) }));
        }
      },
      // Without it the header keeps what it showed.
      () => {},
    );
    return () => {
      live = false;
    };
  }, [call, threadId, running, authRevision, settled, compactions, levelsOffered, modelsOffered]);
  useEffect(() => {
    setSaved(undefined);
    if (!failed || threadId === undefined) {
      return;
    }
    let live = true;
    call("thread.session", { threadId }).then(
      (session) => {
        if (live) {
          setSaved(savedModel(session));
        }
      },
      // Without it the header shows the failure as before.
      () => {},
    );
    return () => {
      live = false;
    };
  }, [call, threadId, failed]);
  const refresh = () => {
    if (threadId === undefined) {
      return;
    }
    void call("thread.state", { threadId }).then(
      (session) => setDetails((previous) => ({ ...previous, session: decodeSession(session) })),
      () => {},
    );
  };
  return [{ ...details, saved }, refresh];
}

/** The models and thinking levels of a running thread; its session has a read of its own. */
async function fetchDetails(
  call: SdkClient["call"],
  threadId: string,
  modelsOffered: boolean,
  levelsOffered: boolean,
): Promise<ThreadDetails> {
  const [models, levels] = await Promise.allSettled([
    modelsOffered ? call("thread.models", { threadId }) : undefined,
    levelsOffered ? call("thread.thinking_levels", { threadId }) : undefined,
  ]);
  return {
    session: undefined,
    models: models.status === "fulfilled" ? decodeModels(models.value) : [],
    modelsLoaded: modelsOffered && models.status === "fulfilled",
    thinkingLevels: levels.status === "fulfilled" ? decodeThinkingLevels(levels.value) : [],
    saved: undefined,
  };
}

/** Each window's last `auth.models` answer and the login state it is for. */
const USABLE_MODELS = new WeakMap<
  object,
  { readonly state: string; readonly models: Promise<ThreadDetails["models"]> }
>();

/**
 * The usable models a thread without a running omp offers (`auth.models`, UI-030), asked once per window and login
 * `state` rather than for every thread shown: each answer comes from a short-lived omp (UI-998). A failed ask is
 * asked again next time.
 */
function usableModels(host: object, call: SdkClient["call"], state: string): Promise<ThreadDetails["models"]> {
  const kept = USABLE_MODELS.get(host);
  if (kept?.state === state) {
    return kept.models;
  }
  const models = call("auth.models", {}).then(decodeModels);
  USABLE_MODELS.set(host, { state, models });
  void models.catch(() => {
    if (USABLE_MODELS.get(host)?.models === models) {
      USABLE_MODELS.delete(host);
    }
  });
  return models;
}

/** The title, or its editor while renaming (`Space r`, `:rename`, the `⋯` popover's Rename). Saving or cancelling
 * leaves the focus on the title (UI-286). */
function Title({ threadId, view }: { threadId: string; view: HeaderView }) {
  const [renaming, setRenaming] = useWindowState(RENAMING_THREAD);
  const actions = useThreadActions();
  const title = useRef<HTMLHeadingElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (renaming !== threadId && refocus.current) {
      refocus.current = false;
      title.current?.focus();
    }
  }, [renaming, threadId]);
  const close = () => {
    refocus.current = true;
    setRenaming(undefined);
  };
  if (renaming !== threadId) {
    return (
      <ChatTitle
        ref={title}
        // A focus target only, after renaming (UI-286).
        tabIndex={-1}
        placeholder={view.placeholder}
        data-testid="thread-title"
        title={view.title}
      >
        {view.title}
      </ChatTitle>
    );
  }
  return (
    <InlineEditor
      testid="rename-form"
      inputTestId="title-input"
      label={text.renameLabel}
      initial={view.placeholder ? "" : view.title}
      onSave={(value) => {
        close();
        if (value !== "") {
          void actions.rename(threadId, value);
        }
      }}
      onCancel={close}
    />
  );
}

/** A one-field form: Enter saves, Escape cancels; the field has the focus when it opens. */
function InlineEditor({
  testid,
  inputTestId,
  label,
  initial,
  onSave,
  onCancel,
}: {
  testid: string;
  inputTestId: string;
  label: string;
  initial: string;
  onSave: (value: string) => void;
  onCancel: () => void;
}): ReactNode {
  const [value, setValue] = useState(initial);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSave(value.trim());
  };
  const onEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
    }
  };
  return (
    <form className="omfp-thread-header__editor" data-testid={testid} onSubmit={submit}>
      <TextField
        label={label}
        hideLabel
        value={value}
        onChange={setValue}
        // The editor opens on request and takes the focus (UI-092)
        autoFocus
        inputProps={{ "data-testid": inputTestId, onKeyDown: onEscape }}
      />
      <Button type="submit" size="sm" variant="primary" data-testid={`${testid}-save`}>
        {text.save}
      </Button>
      <Button size="sm" variant="quiet" data-testid={`${testid}-cancel`} onPress={onCancel}>
        {text.cancel}
      </Button>
    </form>
  );
}

function Chips({ summary, onDone }: { summary: ThreadSummary; onDone?: () => void }): ReactNode {
  return (
    <div className="omfp-thread-header__chips">
      <Lineage summary={summary} onDone={onDone} />
      <MadeByJob summary={summary} onDone={onDone} />
    </div>
  );
}

/** A thread a declared job made (UI-746): `job <name>` in the provenance place; pressing it shows `omfp:jobs`. */
function MadeByJob({ summary, onDone }: { summary: ThreadSummary; onDone?: (() => void) | undefined }): ReactNode {
  const [, reveal] = useWindowState(REVEAL_WIDGET);
  const job = threadJob(summary);
  if (job === undefined) {
    return null;
  }
  return (
    <Button
      size="sm"
      variant="quiet"
      icon={<Icon name="clock" />}
      className="omfp-thread-header__lineage"
      data-testid="thread-job"
      data-job={job}
      aria-label={text.showJobs(job)}
      onPress={() => {
        onDone?.();
        reveal({ reference: "omfp:jobs", nonce: Date.now(), workspaceId: summary.workspaceId });
      }}
    >
      <span className="omfp-thread-header__lineage-label" title={text.showJobs(job)}>
        {text.madeByJob(job)}
      </span>
    </Button>
  );
}

/** Where a fork comes from (UI-664): `Forked from <source> at “<message>”`; pressing it shows the source while it
 * exists. */
function Lineage({ summary, onDone }: { summary: ThreadSummary; onDone?: (() => void) | undefined }): ReactNode {
  const threads = useThreads();
  const actions = useThreadActions();
  const lineage = forkLineage(summary, threads);
  if (lineage === undefined) {
    return null;
  }
  const label = (
    <span className="omfp-thread-header__lineage-label" title={lineage.label}>
      {lineage.label}
    </span>
  );
  if (!lineage.sourceExists) {
    return (
      <span className="omfp-thread-header__lineage" data-testid="fork-lineage">
        <Icon name="git-fork" />
        {label}
      </span>
    );
  }
  return (
    <Button
      size="sm"
      variant="quiet"
      icon={<Icon name="git-fork" />}
      className="omfp-thread-header__lineage"
      data-testid="fork-lineage"
      data-source={lineage.sourceId}
      aria-label={
        lineage.handoff
          ? strings.shell.handoff.returnTo(lineage.sourceTitle)
          : strings.shell.fork.goToSource(lineage.sourceTitle)
      }
      onPress={() => {
        onDone?.();
        actions.select(lineage.sourceId);
      }}
    >
      {label}
    </Button>
  );
}

interface SessionProps {
  readonly threadId: string;
  readonly view: HeaderView;
  /** Refreshes the session after a change. */
  readonly onChanged: () => void;
}

/** Sends a model or thinking change, then refreshes the session; failures go to the frame's error list. */
function useSessionChange(onChanged: () => void): (request: Promise<unknown>) => void {
  const report = useReportError();
  return (request) => {
    request.then(onChanged, report);
  };
}

/** The model list; when omp offers no model, Log in instead (UI-388). Picking a usable model for a thread whose start
 * failed on its saved one stores it and starts omp with it on the same conversation (UI-751). `:model`
 * (`thread.pickModel`, omp's `/model` too) opens the list, or logs in without a model (UI-980). */
function ModelSelect({
  threadId,
  view,
  onChanged,
  isOpen,
  onOpenChange,
}: SessionProps & { isOpen: boolean; onOpenChange: (open: boolean) => void }): ReactNode {
  const call = useCall();
  const report = useReportError();
  const [changing, setChanging] = useWindowState(MODEL_CHANGING);
  const host = useHost();
  const list = useSupports("thread.models", threadId);
  const change = useSupports("thread.set_model", threadId);
  if (!list || !change) return null;
  const pending = changing.includes(threadId);
  const onModel = (key: Key | null) => {
    const model = splitModel(String(key ?? ""));
    if (!host.window.get(MODEL_CHANGING).includes(threadId) && model !== undefined && String(key) !== view.model) {
      setChanging((previous) => [...previous, threadId]);
      if (
        host.window.get(FRAME_LAYOUT) !== "mobile" &&
        host.window.get(SELECTED_THREAD) === threadId &&
        !isBlank(host.window.get(draftKey(threadId)))
      ) {
        host.window.set(FOCUS_COMPOSER, threadId);
      }
      void call("thread.set_model", { threadId, ...model })
        .then(onChanged, report)
        .finally(() => setChanging((previous) => previous.filter((id) => id !== threadId)));
    }
  };
  return (
    <ModelPicker
      {...view}
      threadId={threadId}
      disabled={pending}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      onSelectionChange={onModel}
    />
  );
}

/** The model list's last entry (UI-030): starts a login instead of picking a model; model values hold a `/`. */
const LOGIN_ITEM = "omfp:login";

/** The same usable-model control before and after daemon thread creation; a saved model omp cannot use shows as the
 * selection, marked unavailable and not pickable (UI-751). Its last entry logs in to another provider. */
function ModelPicker({
  threadId,
  model,
  models,
  noModels,
  onSelectionChange,
  disabled = false,
  isOpen,
  onOpenChange,
}: Pick<HeaderView, "model" | "models" | "noModels"> & {
  threadId?: string;
  onSelectionChange: (key: Key | null) => void;
  disabled?: boolean;
  /** Open, when the caller controls it (`thread.pickModel`). */
  isOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}): ReactNode {
  const host = useHost();
  const canLogIn = usePiLogin(threadId);
  if (noModels) {
    return (
      <span className="omfp-thread-header__no-models" data-testid="no-models">
        {text.noModels}
        {canLogIn && (
          <Button
            size="sm"
            variant="primary"
            aria-description={text.logInHint}
            onPress={() => requestLogin(host)}
            data-testid="models-login"
          >
            {text.logIn}
          </Button>
        )}
      </span>
    );
  }
  const unavailable = models.some((option) => option.unavailable === true && option.value === model);
  const items = (options: typeof models) => [
    ...options.map((option) => ({
      id: option.value,
      label: option.label,
      ...(option.note === undefined ? {} : { meta: option.note }),
      ...(option.unavailable === true ? { isDisabled: true } : {}),
    })),
    ...(canLogIn ? [{ id: LOGIN_ITEM, label: text.logInAnother }] : []),
  ];
  return (
    <Select
      label={text.model}
      hideLabel
      iconOnly
      icon={<Icon name={unavailable ? "circle-alert" : "brain"} />}
      placeholder={text.modelPlaceholder}
      data-testid="model-select"
      data-unavailable={unavailable || undefined}
      className="omfp-thread-header__model"
      isDisabled={disabled || models.length === 0}
      items={items(models)}
      search={{ label: text.searchModels, results: (query) => items(searchModels(models, query)) }}
      selectedKey={model ?? null}
      onSelectionChange={(key) => {
        if (key === LOGIN_ITEM) {
          if (canLogIn) requestLogin(host);
        } else {
          onSelectionChange(key);
        }
      }}
      {...(isOpen === undefined ? {} : { isOpen })}
      {...(onOpenChange === undefined ? {} : { onOpenChange })}
    />
  );
}

/** Why the model list shows the saved model unavailable and what to do (UI-751): pick a usable model, or Log in. */
function UnavailableModel({ view }: { view: HeaderView }): ReactNode {
  if (view.unavailable === undefined) {
    return null;
  }
  const sentence = text.modelUnavailable(view.unavailable);
  return (
    <p className="omfp-thread-header__unavailable" data-testid="model-unavailable" role="status" title={sentence}>
      {sentence}
    </p>
  );
}

function ThinkingSelect({
  threadId,
  view,
  fallbackLevels,
  onChanged,
}: SessionProps & { readonly fallbackLevels?: readonly string[] }): ReactNode {
  const call = useCall();
  const change = useSessionChange(onChanged);
  const list = useSupports("thread.thinking_levels", threadId);
  const set = useSupports("thread.set_thinking", threadId);
  if (!list || !set) return null;
  const levels =
    fallbackLevels !== undefined
      ? view.thinking !== undefined && !fallbackLevels.includes(view.thinking)
        ? [view.thinking, ...fallbackLevels]
        : fallbackLevels
      : view.thinkingLevels;
  const onThinking = (key: Key | null) => {
    const level = String(key ?? "");
    if (levels.includes(level) && level !== view.thinking) {
      change(call("thread.set_thinking", { threadId, level }));
    }
  };
  return (
    <Select
      label={text.thinking}
      hideLabel
      placeholder={text.thinkingPlaceholder}
      data-testid="thinking-select"
      items={levels.map((level) => ({ id: level, label: level }))}
      selectedKey={view.thinking ?? null}
      onSelectionChange={onThinking}
    />
  );
}

/** Context usage with the live auto-compaction threshold (UI-1255), and session cost. */
function Usage({ threadId, view }: { threadId: string; view: HeaderView }): ReactNode {
  const usage = view.usage;
  const threshold = usage?.compactionThresholdTokens;
  const description =
    threshold === undefined ? view.context : `${view.context}; ${text.compactionThreshold(threshold)}`;
  return (
    <>
      {usage !== undefined && (
        <span className="omfp-thread-header__meter" title={description}>
          <Meter
            value={usage.used}
            max={usage.total}
            label={`${text.contextUsage}: ${description ?? ""}`}
            {...(threshold === undefined ? {} : { threshold: threshold / usage.total, showThreshold: true })}
            data-testid="context-usage"
          />
        </span>
      )}
      <SessionCost threadId={threadId} />
    </>
  );
}

/** The cost (UI-690): the session's own, then its subagents' in parentheses; follows the thread while mounted. */
function SessionCost({ threadId }: { threadId: string }): ReactNode {
  const cost = costLabel(useThreadCost(threadId));
  return (
    cost !== undefined && (
      <span
        className="omfp-thread-header__cost"
        data-testid="session-cost"
        role="img"
        title={cost.description}
        aria-label={cost.description}
      >
        {cost.text}
      </span>
    )
  );
}

/** Log in when omp needs one (UI-388), and stop/restart; `onDone` runs after pressing one (closes the compact header's
 * popover). Why the process failed is the state's tooltip and the `⋯` popover's first line (UI-482). */
function ProcessAction({ threadId, view, onDone }: { threadId: string; view: HeaderView; onDone?: () => void }) {
  const actions = useThreadActions();
  const host = useHost();
  const canLogIn = usePiLogin(threadId);
  return (
    <>
      {canLogIn && view.login && (
        <Button
          size="sm"
          variant="primary"
          aria-description={text.logInHint}
          data-testid="header-login"
          onPress={() => {
            onDone?.();
            requestLogin(host);
          }}
        >
          {text.logIn}
        </Button>
      )}
      {view.action !== undefined && (
        <Button
          size="sm"
          icon={<Icon name={view.action === "stop" ? "square" : "refresh-cw"} />}
          data-testid="process-action"
          data-action={view.action}
          onPress={() => {
            onDone?.();
            void (view.action === "stop" ? actions.stop(threadId) : actions.restart(threadId));
          }}
        >
          {view.action === "stop" ? text.stop : text.restart}
        </Button>
      )}
    </>
  );
}

/** The thread's approval mode when it is not `yolo` (UI-1052): some tool calls wait for the user. */
function ApprovalsChip({ view }: { view: HeaderView }): ReactNode {
  if (view.approvals === undefined) {
    return null;
  }
  return (
    <Chip
      tone="warning"
      icon={<Icon name="circle-alert" />}
      title={view.approvals.description}
      aria-label={view.approvals.description}
      data-testid="approval-mode"
    >
      {view.approvals.label}
    </Chip>
  );
}

/**
 * The tools mark of a thread created with a tool list (UI-1241): a small ghost chip with a wrench and how many tools
 * it keeps, focusable, whose kit tooltip lists them (or says there is none).
 */
function ToolsChip({ summary }: { summary: ThreadSummary }): ReactNode {
  const tools = threadTools(summary);
  if (tools === undefined) {
    return null;
  }
  return (
    <TooltipTrigger delay={300}>
      <Focusable>
        <Chip
          variant="ghost"
          icon={<Icon name="wrench" />}
          role="img"
          aria-label={tools.tip}
          className="omfp-thread-header__tools omfp-focus-ring"
          data-testid="thread-tools"
          data-count={tools.tools.length}
        >
          {tools.label}
        </Chip>
      </Focusable>
      <Tooltip data-testid="thread-tools-tip">{tools.tip}</Tooltip>
    </TooltipTrigger>
  );
}

/** Copy and export the whole conversation (UI-793), as `:copy` and `:export` do (UI-790, UI-791). */
function ConversationActions({ threadId, onDone }: { threadId: string; onDone: () => void }): ReactNode {
  const conversation = useConversationActions();
  const urls = useUrlActions();
  return (
    <div className="omfp-thread-header__actions">
      <Button
        size="sm"
        icon={<Icon name="copy" />}
        data-testid="copy-conversation"
        onPress={() => {
          onDone();
          void conversation.copy(threadId);
        }}
      >
        {strings.shell.conversation.copy}
      </Button>
      <Button
        size="sm"
        data-testid="copy-chat-link"
        onPress={() => {
          onDone();
          urls.copy(location.origin + threadLaunchPath(threadId));
        }}
      >
        {strings.shell.handoff.copy}
      </Button>
      <Button
        size="sm"
        icon={<Icon name="download" />}
        data-testid="export-conversation"
        onPress={() => {
          onDone();
          void conversation.export(threadId);
        }}
      >
        {strings.shell.conversation.export}
      </Button>
    </div>
  );
}

/** Compact the context, with the summary's focus when the field has one (UI-912), as `:compact` does (UI-910); nothing
 * when the daemon has no `thread.compact`. */
function Compaction({ threadId, onDone }: { threadId: string; onDone: () => void }): ReactNode {
  const actions = useThreadActions();
  const supported = useSupports("thread.compact", threadId);
  const [focus, setFocus] = useState("");
  const labels = strings.shell.compaction;
  if (!supported) {
    return null;
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onDone();
    void actions.compact(threadId, focus);
  };
  return (
    <form className="omfp-thread-header__compaction" data-testid="compaction" onSubmit={submit}>
      <TextField
        label={labels.focus}
        hideLabel
        placeholder={labels.focusPlaceholder}
        value={focus}
        onChange={setFocus}
        inputProps={{ "data-testid": "compaction-focus" }}
      />
      <Button type="submit" size="sm" icon={<Icon name="fold-vertical" />} data-testid="compact-context">
        {labels.compact}
      </Button>
    </form>
  );
}

/** Archive (unarchive when archived) and immediate delete (UI-026). */
function Lifecycle({ threadId, archived, onDone }: { threadId: string; archived: boolean; onDone?: () => void }) {
  const actions = useThreadActions();
  return (
    <div className="omfp-thread-header__lifecycle">
      <Button
        size="sm"
        icon={<Icon name="archive" />}
        data-testid="archive-thread"
        onPress={() => {
          onDone?.();
          void (archived ? actions.unarchive(threadId) : actions.archive(threadId));
        }}
      >
        {archived ? text.unarchive : text.archive}
      </Button>
      <Button
        size="sm"
        variant="danger"
        icon={<Icon name="trash-2" />}
        data-testid="delete-thread"
        onPress={() => {
          onDone?.();
          void actions.remove(threadId);
        }}
      >
        {text.delete}
      </Button>
    </div>
  );
}

/** The thread's state (UI-157, UI-483): glyph and word without a box, popping when it changes after the header opened;
 * why the process failed as its tooltip and accessible description. */
function HeaderState({ status, failure }: { status: ThreadStatus; failure: string | undefined }): ReactNode {
  const first = useRef(status);
  return (
    <StateBadge
      key={status}
      state={threadMark(status)}
      fresh={status !== first.current}
      bare
      title={failure}
      aria-description={failure}
      data-testid="thread-state"
      data-status={status}
    >
      {statusLabel(status)}
    </StateBadge>
  );
}

/**
 * The count of background commands and subagents of the thread while some run (UI-274, UI-747), an icon button beside
 * the model that says what it counts in its tooltip and accessible name; a press shows `omfp:background` — its tab, or
 * a tab of `main` (or a floating panel) when the view lacks it. Its own component: only it follows the thread's events.
 */
function BackgroundBadge({ threadId }: { threadId: string }): ReactNode {
  const { count, label, progress, details } = useBackgroundBadge(threadId);
  const [, reveal] = useWindowState(REVEAL_WIDGET);
  if (count === 0) {
    return null;
  }
  return (
    <TooltipTrigger delay={300}>
      <Button
        size="sm"
        icon={<Icon name="loader-circle" />}
        aria-label={label}
        data-testid="background-badge"
        data-count={count}
        onPress={() => reveal({ reference: "omfp:background", nonce: Date.now() })}
      >
        <span className="omfp-thread-header__background">
          {count}
          {progress !== undefined && (
            <span className="omfp-job-progress" data-testid="background-badge-progress">
              {progress}
            </span>
          )}
        </span>
      </Button>
      <Tooltip className="omfp-thread-header__background-tip" data-testid="background-badge-tip">
        {details === undefined ? label : `${label}\n${details}`}
      </Tooltip>
    </TooltipTrigger>
  );
}
