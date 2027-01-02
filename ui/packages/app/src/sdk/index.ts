/**
 * `omfp/sdk` (AGT-016): what every widget builds on, built-in or written by an agent (docs/specs/08-agent-control.md);
 * the bundle exposes this module to widget modules through the page's import map (AGT-012).
 *
 * A window creates one {@link OmfpHost} over its protocol client ({@link createHost}) and provides it with
 * {@link OmfpProvider}; widgets then use only the hooks.
 *
 * `ui/packages/daemon/docs/sdk.md` (`omfp://docs/sdk`) and `kit.md` (`omfp://docs/kit`) are the references of the
 * hooks and components agents use: keep them complete there.
 */

// View models, strings and helpers the built-in widgets use (AGT-016, AGT-021): a copied built-in imports them from
// `omfp/sdk` like any agent widget.
export { elementScroll, type VirtualItem } from "@tanstack/react-virtual";
export { type Binding, keyLabel, keyToken } from "../keymap/keymap.ts";
export type { Noun } from "../strings/chat.ts";
export { strings } from "../strings/index.ts";
export { type AnsiRun, ansiLines, ansiRuns } from "../vm/ansi.ts";
export { type BackgroundRow, type BackgroundSections, type JobTimes, lastOutputLine } from "../vm/background.ts";
export {
  AGENT_ITEMS,
  BODY_LINES,
  bodyCut,
  type Cut,
  diffCut,
  earlierLines,
  follows,
  LIST_ITEMS,
  liveBody,
  MATCH_ITEMS,
  QUESTION_ITEMS,
  READ_LINES,
  textLines,
  todoShown,
  type WindowScroll,
  wheelScrolls,
} from "../vm/bounded.ts";
export type { AstMatch, EditedFile } from "../vm/code-intel.ts";
export {
  acceptGhost,
  activityOf,
  alternative,
  behavior,
  type ComposerBinding,
  canAbort,
  commandsOf,
  complete,
  completeFile,
  composerCommandKeys,
  composerQueueModifier,
  type FileMention,
  fileMention,
  fileSuggestions,
  followGhost,
  INTERRUPT_WINDOW_MS,
  imageAttachment,
  interruptAction,
  isBlank,
  isBusy,
  isSentEcho,
  isShellWithFiles,
  keyAction,
  type Modifiers,
  preferredNewlineKey,
  preferredQueueKey,
  preferredSendKey,
  promptText,
  queueKeys,
  queueModifier,
  restoreCleared,
  restoreDraft,
  restoredImages,
  restoredTexts,
  restoreFailedPrompt,
  restoreFailedPrompts,
  type SendMode,
  type Suggestion,
  sendMode,
  slashSuggestions,
  type ThreadActivity,
  type WordGhost,
  wordAt,
  wordGhost,
} from "../vm/composer.ts";
export {
  type DebugBreakpointRow,
  type DebugFrameRow,
  type DebugLocation,
  type DebugStop,
  type DebugVariableRow,
  type DebugView,
  debugView,
} from "../vm/debug.ts";
export {
  closeTab,
  type FileTab,
  type FileTabs,
  type FloatingPanel,
  fileName,
  fileTabId,
  movePanel,
  NO_FILE_TABS,
  type OpenFileOptions,
  type OpenFiles,
  openedTabIds,
  openWidgetTab,
  originalFromPatch,
  resizePanel,
  type WidgetTab,
  widgetTabId,
} from "../vm/files.ts";
export {
  cardQuestion as formCardQuestion,
  cardTitle as formCardTitle,
  fieldQuestions as formFieldQuestions,
} from "../vm/form/data.ts";
export type {
  ChoiceField as FormChoiceField,
  FormBlock,
  FormField,
  FormSection,
  FormSpan,
  HtmlForm,
  SwipeCard as FormCard,
  TextField as FormTextField,
} from "../vm/form/parse.ts";
export { canReceiveNote, handoffAddress, pairedChats, receivedHandoff, sameDraft } from "../vm/handoffs.ts";
export {
  compactionsEnded,
  costLabel,
  decodeHarnesses,
  decodeModels,
  decodeSession,
  decodeThinkingLevels,
  defaultHarness,
  effortLevels,
  type HeaderView,
  handoffExcerpt,
  handoffThreadId,
  headerView,
  type ModelChoice,
  type ModelOption,
  modelOption,
  NO_DETAILS,
  savedModel,
  searchModels,
  splitModel,
  type ThreadCost,
  type ThreadDetails,
  threadCost,
  withModel,
} from "../vm/header.ts";
export {
  type HistoryStep,
  type HistoryWalk,
  historyDown,
  historyUp,
  onFirstLine,
  onLastLine,
} from "../vm/history.ts";
export {
  type AskForm,
  cardKey,
  checkAsk,
  checkForm,
  chooseFormOption,
  chooseFormOther,
  closedRows,
  type Dialog as InteractionDialog,
  decideFormCard,
  emptyAskForm,
  emptyFormDraft,
  type FieldDraft as FormFieldDraft,
  type FormCardVerdict,
  type FormCheck,
  type FormDraft,
  formatCountdown,
  formCardSwipe,
  formData,
  formDeckLabel,
  formImageSource,
  formOf,
  isDialog,
  remainingMs,
  setCustom,
  setFormOther,
  setFormText,
  svgImageSource,
  timeoutMs,
  title as interactionTitle,
  toggleOption,
  undoFormCard,
} from "../vm/interaction.ts";
export { type InterruptedTurn, interruptedTurn } from "../vm/interrupted.ts";
export { jobProgressLabel, runningJobProgress } from "../vm/job-progress.ts";
export {
  formatWhen,
  type JobCountsView,
  type JobEventKind,
  type JobRow,
  jobCountsView,
  jobRow,
  type RunRow,
  runEventKinds,
  runMark,
  runOutcome,
  runRow,
  startedByText,
  threadJob,
} from "../vm/jobs.ts";
export {
  type FieldState,
  LINE_EDIT_COMMANDS,
  type LineEdit,
  type LineEditCommand,
  lineEdit,
} from "../vm/line-edit.ts";
export {
  loginCompletions,
  logoutCompletions,
  logoutSummary,
  needsLogin,
  providerName,
  withAuthenticated,
} from "../vm/login.ts";
export { markdownChunks } from "../vm/markdown.ts";
export {
  MCP_IDLE,
  type McpMark,
  type McpPending,
  type McpRow,
  type McpTests,
  mcpRows,
  mcpStatus,
  reauthPrompt,
  withTests,
} from "../vm/mcp.ts";
export type { NoticeRow } from "../vm/notice.ts";
export { loopbackCallback, OpenedUrlWatch, openedUrls, urlHost } from "../vm/opened-url.ts";
export {
  applyEdit,
  type Edited,
  editPaste,
  expandPastes,
  insertPaste,
  isLargePaste,
  isRawPaste,
  lineCount,
  normalizePaste,
  rawPasteKeys,
  removePaste,
} from "../vm/paste.ts";
export { landedIds, type PendingPrompt, pendingPrompt, settlePending, unlanded } from "../vm/pending.ts";
export {
  backlogThreads,
  DOUBLE_TAP_MS,
  DOUBLE_TAP_SLOP_PX,
  formatQueueWait,
  isDoubleTap,
  isTapGesture,
  laggingThreads,
  type PendingQueueOp,
  QUEUE_SUMMARY_THRESHOLD,
  type QueueChip,
  type QueueOp,
  queueBreakdown,
  queueChips,
  queueDepth,
  queueOpApplied,
  removedQueueImages,
  restoreEditedQueueDraft,
  settleQueueOp,
  TAP_MOVE_SLOP_PX,
  type TapPoint,
} from "../vm/queue.ts";
export { ScrollIntent } from "../vm/scroll-intent.ts";
export {
  matchingBlocks as searchMatchingBlocks,
  matchingSteps as searchMatchingSteps,
  occurrenceIndex as searchOccurrenceIndex,
  occurrences as searchOccurrences,
  revealScroll as searchRevealScroll,
  revealScrollLeft as searchRevealScrollLeft,
  type SearchCursor,
  searchPattern,
  stepSearch,
} from "../vm/search.ts";
export { type SlashRoute, slashAction, slashLineCommands, withSlashCommand } from "../vm/slash.ts";
export {
  isSwarmSuspended,
  readPlan,
  readStartedSwarm,
  readSwarm,
  readSwarmAmount,
  readSwarmList,
  readTargets,
  swarmRequestId,
  swarmSpend,
  swarmStartRefused,
  swarmStatus,
} from "../vm/swarm.ts";
export type { SystemRow } from "../vm/system.ts";
export { hasTags, parseTagQuery, type TagQuery, tagLabel } from "../vm/tags.ts";
export {
  type ForkLineage,
  forkLineage,
  statusLabel,
  type ThreadStatus,
  type ThreadTools,
  threadMark,
  threadTools,
} from "../vm/threads.ts";
export { type TodoPhaseView, type TodoRow, type TodosView, todosView } from "../vm/todos.ts";
export { type CardImage, expandedByDefault, formatDuration, type ToolCard, type Turn } from "../vm/tool.ts";
export {
  type AnswerState,
  type AstEditFile,
  type CardAnswerView,
  type EditPreviewFile,
  type FolderPath,
  folderPath,
  type SearchFile,
  type SubagentRun,
  type TodoPhase,
  type TodoTask,
  type ToolView,
} from "../vm/tool-view.ts";
export {
  type Block as MessageBlock,
  type DayMark,
  type DaySeparator,
  type Detail as TranscriptDetail,
  daySeparator,
  estimateRowHeight as estimateTranscriptRowHeight,
  type Item as TranscriptItem,
  items as transcriptItems,
  type MessageView,
  type OutlineEntry as TranscriptOutlineEntry,
  opensStep,
  type Role as MessageRole,
  type RowContent as TranscriptRowContent,
  rowContent as transcriptRowContent,
  type Step as TranscriptStep,
  sentMessageView,
  startOfDay,
  transcriptOutline,
  turnOf as transcriptTurn,
} from "../vm/transcript.ts";
export {
  messageEntryId,
  type NavigateOutcome,
  navigateOutcome,
  type TreeRow,
  type TreeView,
  treeView,
  withEditorText,
} from "../vm/tree.ts";
export type { ThreadViewChoice, ViewChoices } from "../vm/view-choices.ts";
export {
  arrivalScroll,
  atBottom,
  farFromBottom,
  halfPageScrollTop,
  INITIAL_PIN,
  type ItemEdges,
  type ItemExtent,
  isScrollUpKey,
  keyScrollTop,
  type MoveCommand,
  mountScrollTop,
  movedUpByUser,
  type NavCommand,
  navTarget,
  nextScrollPosition,
  type PinEvent,
  type PinState,
  ProgrammaticScrolls,
  pagerScroll,
  pinReducer,
  refocusAfterScroll,
  type ScrollPosition,
  scrollPosition,
  TouchScrollGuard,
} from "../vm/virtual.ts";
export { type FolderRow, type WorkspaceRow, workspaceRow } from "../vm/workspaces.ts";
export {
  canSendPrompt,
  closeThread,
  copyToChat,
  currentWorkspaceId,
  daemonMessage,
  defaultDraft,
  draftOn,
  errorMessage,
  mayHaveRun,
  rememberChoice,
  removeWorkspace,
  reportError,
  reportSuccess,
  reportTaken,
  requestLogin,
  restorePromptDraft,
  type ThreadActions,
  threadActions,
  type UrlActions,
  useCanSendPrompt,
  useCurrentWorkspaceId,
  useDraftComposer,
  usePromptReminder,
  usePromptReview,
  useReportError,
  useReportSuccess,
  useThreadActions,
  useUrlActions,
} from "./actions.ts";
export { chooseView, useActiveView, useViewChoicesUpkeep } from "./active-view.ts";
export { type Answer, type CardInfoScope, CardScope, useAnswer } from "./answer.ts";
export { type Background, useBackground, useBackgroundBadge, useRunningInBackground } from "./background.ts";
export { CardWidget, type CardWidgetProps, CardWidgetScope } from "./card.tsx";
export { changeRunsKey, useChangeRuns } from "./change-runs.ts";
export { type Clock, ClockContext, useClock, useTickingClock } from "./clock.ts";
export { type Command, CommandRegistry, presetOf, SCOPE_ATTRIBUTE, scopesAt } from "./commands.ts";
export {
  type ComposerPart,
  type ComposerPartProps,
  ComposerParts,
  type DraftPartProps,
  useComposerHeld,
  useComposerParts,
} from "./composer-parts.ts";
export {
  CONTEXT_TARGET_KINDS,
  type ContextMenu,
  type ContextMenuEntry,
  type ContextMenuItem,
  ContextMenus,
  type ContextTarget,
  type ContextTargetKind,
  contextMenuEntries,
  contextTargetAt,
  LINE_ATTRIBUTE,
  MESSAGE_ATTRIBUTE,
  PATH_ATTRIBUTE,
  runContextEntry,
  THREAD_ATTRIBUTE,
} from "./context-menu.ts";
export { type ConversationActions, conversationActions, useConversationActions } from "./conversation.ts";
export { useThreadCost } from "./cost.ts";
export type { FileViewer, FileViewerFailure, FileViewerProps } from "./file-viewers.ts";
export {
  cancelFilePicker,
  chooseFile,
  EDITOR_MODE,
  errorCode,
  FILE_PICKER,
  type FileLoadStatus,
  type FilePicker,
  type FilePoll,
  type FileState,
  type FileTabsState,
  FLOATING_FILES,
  floatingWidgetKey,
  type MissingOutcome,
  OPEN_FILES,
  openFile,
  type SaveResult,
  uploadFile,
  useFile,
  useFileTabs,
  useFileUrl,
  useFileViewer,
  useFindFile,
  useMissingFile,
  useOpenFile,
} from "./files.ts";
export type { FrameScheduler, ModelSource, Snapshot } from "./frame-store.ts";
export {
  type CallState,
  registerCommand,
  supports,
  useAnnounce,
  useCall,
  useCommand,
  useConnection,
  useContextMenu,
  useIndex,
  useSnapshot,
  useSupports,
  useThread,
  useThreadSummary,
  useThreads,
  useTopic,
  useViews,
  useWindowState,
  useWorkspace,
  useWorkspaces,
  type WorkspaceData,
} from "./hooks.ts";
export {
  type Announcement,
  createHost,
  type HostOptions,
  type OmfpHost,
  OmfpProvider,
  type SdkClient,
  useHost,
} from "./host.tsx";
export type {
  InitApi,
  InitBinding,
  InitCommand,
  InitContext,
  InitError,
  InitEventKind,
  InitFile,
  InitFolder,
  InitJobs,
  InitSnapshot,
  InitWorkspace,
  ThreadEventKind,
  ViewsApi,
} from "./init.ts";
export { Layout, type ViewEntry, type ViewOrigin, type ViewSpec } from "./init-views.ts";
export { IOS_CHANGED, type IosApp, iosApp } from "./ios-app.ts";
export { type JobActions, type Jobs, jobActions, useJobs } from "./jobs.ts";
export {
  type AttachedFile,
  AUTH_REVISION,
  CLOSE_THREAD,
  type CloseRequest,
  COLOR_SCHEME,
  type ColorScheme,
  type ConflictChild,
  DELETE_WORKSPACE,
  DRAFT_CREATING,
  DRAFT_MESSAGE,
  DRAFT_READS,
  DRAFT_THREAD,
  type Draft,
  type DraftThread,
  draftKey,
  draftPin,
  EMPTY_DRAFT,
  ERRORS,
  FOCUS_COMPOSER,
  FRAME_LAYOUT,
  type FrameLayout,
  HANDOFF,
  KEYMAP_BINDINGS,
  LAST_MODELS,
  LOGIN,
  type LoginRequest,
  MODEL_CHANGING,
  MODEL_REVISION,
  NO_DEFAULT_ACCOUNT,
  OPEN_BACKGROUND_JOB,
  OPEN_JOB,
  type OpenBackgroundJobRequest,
  type OpenJobRequest,
  type Paste,
  RENAMING_THREAD,
  RESET_VIEWS,
  REVEAL_WIDGET,
  type ReportedError,
  type RevealRequest,
  SELECTED_THREAD,
  SHOW_IO,
  SUCCESSES,
  type Success,
  SWITCHER_OPEN,
  threadReadsKey,
  undecided,
  ZEN_MODE,
} from "./keys.ts";
export { type Mcp, type McpOptions, mcpText, useMcp, useMcpTool } from "./mcp.ts";
export { callUser, callWorkspace, onThreadSignal, useDeclaresMethod, useMethod } from "./methods.ts";
export type { Importer, LoadedWidget, WidgetLoadError } from "./modules.ts";
export {
  MESSAGES,
  type Message,
  type MessageTone,
  type Navigate,
  NOTICES,
  type Notice,
  type NoticeRequest,
  type NoticeRoute,
  Notices,
  type NoticeTimers,
  type NoticeTone,
  type NotifyRequest,
  sendNotify,
  useNotify,
} from "./notify.ts";
export { type PathSources, usePathSources } from "./paths.ts";
export {
  type ReportSink,
  type ReportTimers,
  type SlotIdentity,
  type SlotLoad,
  SlotReport,
  SlotReportScope,
  WidgetReporter,
} from "./reports.ts";
export {
  highlightRegistry,
  paintSearchHighlights,
  SEARCH_CURRENT_HIGHLIGHT,
  SEARCH_MATCH_HIGHLIGHT,
  type SearchMarks,
} from "./search-highlights.ts";
export {
  DEFAULT_DENSITY,
  DEFAULT_FONT_SIZE,
  DEFAULT_MOTION,
  DEFAULT_NOTIFICATIONS,
  DEFAULT_SKIN,
  DEFAULT_THEME,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  RECENT_THREADS_MAX,
  useSetSettings,
  useSettings,
} from "./settings.ts";
export {
  type PhoneAreas,
  type ShellArea,
  type ShellViewControls,
  usePhoneAreas,
  useShellViews,
} from "./shell-controls.ts";
export { ShellSlot, type ShellSlotProps, ShellSlotScope } from "./shell-slot.tsx";
export {
  type Job,
  type JobOptions,
  type JobRunStatus,
  type StoredUpdate,
  type Terminal,
  type TerminalOptions,
  type TerminalScreenOptions,
  type ToolRunInfo,
  type ToolRunTarget,
  useJob,
  useStored,
  useTerminal,
  useToolRun,
} from "./sources.ts";
export { useHeaderView, usePiLogin, useThreadDetails } from "./thread-details.ts";
export { ThreadLink, threadLaunchPath } from "./thread-link.tsx";
export {
  type TranscriptScrollListener,
  type TranscriptView,
  TranscriptViewScope,
  useTranscriptView,
} from "./transcript-view.ts";
export { measureLaidOut, useVirtualizer } from "./virtual.ts";
export {
  useWidget,
  type WidgetComponent,
  type WidgetInfoScope,
  type WidgetProps,
  WidgetScope,
} from "./widget.ts";
export { type KeyValueStorage, type Update, type WindowKey, windowKey } from "./window-store.ts";
export { parseYaml, type YamlResult } from "./yaml.ts";
