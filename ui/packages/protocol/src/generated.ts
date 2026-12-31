// The protocol's params, results, DTOs, topic events and errors, with the `Methods` table. First generated from the
// Rust daemon's JSON Schemas; since the cutover to the TypeScript daemon (D-25) maintained by hand: edit it with the
// method or type it describes. Biome leaves its formatting alone (ui/biome.json), as the generator wrote it.

import type { ProcessState } from "@omfp/core";
import type * as Chats from "./handoffs.ts";
import type { DefaultSelection, ForkOrigin, Handoff, HarnessCatalog, HarnessIdentity } from "./harness.ts";
import type {
  CreatedBy,
  JobInfo,
  JobsState,
  JobView,
  RunInfo,
  TerminalInfo,
  TerminalStatus,
} from "./jobs.ts";
import type * as Changes from "./overlay.ts";
import type {SwarmTarget} from "./publication.ts";
import type { SwarmControl, SwarmPlan, SwarmSummary, SwarmView } from "./swarm.ts";

/** Protocol version announced in `system.hello` (PRT-004). */
export const PROTOCOL_VERSION = 1;

/** Largest text frame either side may send. */
export const MAX_FRAME_BYTES = 16777216;

/**
 * A background job a thread's agent started (`job_start`, AGT-320), as its summary lists it (PRT-354): its id, its
 * command, its state as `jobs.output` reports it (PRT-351) and its exit code once it exited.
 */
export type AgentJob = {
  command: string;
  /** `null` while it runs or when a signal ended it. */
  exitCode: number | null;
  jobId: string;
  /** The label its agent gave it (`job_start`'s `name`). */
  name?: string | null;
  /** The latest progress the job's agent reported, only while the job runs (PRT-355). */
  progress?: JobProgress;
  /** `completed` on exit 0, `failed` on another exit or a signal, `cancelled` when killed (PRT-351). */
  state: "running" | "completed" | "failed" | "cancelled";
};

/** The latest report from `job_progress` (AGT-326). Each field is optional. */
export type JobProgress = {
  /** Estimated completion as Unix epoch milliseconds. */
  etaAt?: number;
  /** Short status note supplied by the agent (at most 500 characters). */
  note?: string;
  /** Estimated percent complete, from 0 to 100. */
  percent?: number;
};

/**
 * `agents.jobs` (AGT-460..AGT-462): how long `job_start`'s `ready` waits without its own `timeout`
 * (`readyTimeoutSeconds`, default 30), how many lines matching a job's `notify` may come within how long
 * (`notifyMaxLines`, default 10, within `notifyWindowSeconds`, default 5) before its notices stop, and how long a
 * `notify` or `ready.log` pattern may take on one output line before it is given up (`patternTimeoutMs`, default 250).
 * Read when a job starts.
 */
export type AgentJobsSettings = {
  notifyMaxLines?: number | null;
  notifyWindowSeconds?: number | null;
  patternTimeoutMs?: number | null;
  readyTimeoutSeconds?: number | null;
};

/**
 * `agents.notify` params (PRT-452, DMN-1022): a notification about the calling thread; title and body trimmed, at most
 * 100 and 500 characters.
 */
export type AgentNotifyParams = {
  body: string;
  title: string;
  /** `high` reaches the user's devices even while they use an omfp window. Default `normal`. */
  urgency?: Urgency | null;
};

/** `agents.open_file` params (PRT-452, DMN-1023): a file the user's window following the calling thread opens. */
export type AgentOpenFileParams = {
  /** Line to scroll to, from 1. */
  line?: number | null;
  /**
   * Relative to the workspace folder, absolute, or a bare or partial name the
   * window looks up.
   */
  path: string;
};

/** `agents.open_file` result: the window asked to open the file. */
export type AgentOpenedFile = {
  connection: number;
};

/** `agents.set_title` params (PRT-452, DMN-1024): the calling thread's new title, trimmed, 1..200 characters. */
export type AgentSetTitleParams = {
  title: string;
};

/**
 * `agents.compaction` (AGT-434): whether pi compacts a thread's context when it fills up or overflows, then goes on
 * (`enabled`, default `true`), and pi's knobs: the tokens kept free for the prompt and the reply (`reserveTokens`,
 * pi's default 16384) and the recent tokens kept as they are (`keepRecentTokens`, default 20000). A declaration may
 * give `true` or `false` for `{ enabled }`.
 */
export type AgentCompactionSettings = {
  enabled?: boolean | null;
  keepRecentTokens?: number | null;
  reserveTokens?: number | null;
};

/** How pi delivers the messages of one queue (AGT-506): every queued one at once, or one at a time. */
export type AgentQueueMode = "all" | "one-at-a-time";

/**
 * `agents.queue` (DMN-1361, AGT-506): how pi delivers the messages queued while a thread's agent works. `steering`
 * (default `all`): the steers queued during a turn go in together after it, or one per turn; `followUp` (default
 * `one-at-a-time`): the follow-ups go in one per run, or together when the run ends.
 */
export type AgentQueueSettings = {
  followUp?: AgentQueueMode | null;
  steering?: AgentQueueMode | null;
};

/**
 * `agents.retry` (AGT-435): whether pi retries a model call failing with a transient provider error (overloaded, rate
 * limited, 5xx) after a growing delay (`enabled`, default `true`), and pi's knobs: how many times (`maxRetries`,
 * default 3), the first delay, doubled at each attempt (`baseDelayMs`, default 2000), and the longest delay
 * (`maxDelayMs`, pi's default). A declaration may give `true` or `false` for `{ enabled }`.
 */
export type AgentRetrySettings = {
  baseDelayMs?: number | null;
  enabled?: boolean | null;
  maxDelayMs?: number | null;
  maxRetries?: number | null;
};

/**
 * `agents.subagents` (AGT-467): what a `task` item's `budget` (model requests) does: at `budgetNoticePercent` of it
 * (default 100) the subagent is told once to wrap up; at `budgetStopPercent` of it (default 150) it is stopped. Read
 * at each model request of a subagent with a budget.
 */
export type AgentSubagentsSettings = {
  budgetNoticePercent?: number | null;
  budgetStopPercent?: number | null;
};

/**
 * Per-workspace settings of the agents (DMN-1204, AGT-411): the user's init file declares them for every workspace, a
 * workspace's `.omfp/init.ts` overrides them there; an absent value is the default.
 */
export type AgentsSettings = {
  /**
   * Whether threads get pi's `codemode` tool, which runs a JavaScript script calling the other tools (default `true`,
   * AGT-412). Read when a thread's host starts; a change restarts idle threads.
   */
  codemode?: boolean | null;
  /**
   * pi's automatic compaction (AGT-434). Read when a thread's host starts; a change restarts idle threads.
   */
  compaction?: AgentCompactionSettings | null;
  /** The background jobs agents start (AGT-461, AGT-462). */
  jobs?: AgentJobsSettings | null;
  /**
   * How deep child threads nest (1..=8, default 2): threads above this depth (a thread without a parent is 0, its
   * children 1) have the `task` tool, and `threads.create` refuses a child deeper. Read when a thread's host starts; a change restarts idle threads.
   */
  maxDepth?: number | null;
  /**
   * The model new threads start with, `<provider>/<id>` (DMN-1362): stored with each thread when it is created, unless
   * it is created with a model of its own or is a child taking its parent's. Absent: the daemon's `--model`. Existing
   * threads keep theirs.
   */
  model?: string | null;
  /**
   * How pi delivers queued steers and follow-ups (DMN-1361). Read when a thread's host starts; a change restarts idle
   * threads.
   */
  queue?: AgentQueueSettings | null;
  /**
   * pi's automatic retries (AGT-435). Read when a thread's host starts; a change restarts idle threads.
   */
  retry?: AgentRetrySettings | null;
  /** The subagents' `budget` (AGT-467). */
  subagents?: AgentSubagentsSettings | null;
  /**
   * The thinking level new threads start with (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; DMN-1362),
   * stored with each thread as `model` is.
   */
  thinkingLevel?: string | null;
};

/** `"all"`: no bound on the threads a window keeps (UI-996). */
export type AllThreads = "all";

/** `windows.answer` params (PRT-124): a window's answer to the daemon's request `requestId`. */
export type AnswerWindowParams = {
  answer: WindowAnswer;
  requestId: string;
};

/**
 * A thread's approval mode: which tool calls the thread's host asks the user to approve before they run (DMN-952,
 * DMN-953). Read-only tools run without asking in every mode; any other value is `bad_request`.
 */
export type ApprovalMode =
  /** Runs read-only tools; asks before every other tool, file edits included. */
  | "always-ask"
  /**
   * Like `always-ask`, but the question can allow the tool (for `omfp_call`, that method) for the rest of the
   * thread host's session (DMN-954).
   */
  | "always-ask-cached"
  /** Runs read-only tools and file edits (`edit`, `write`); asks before the rest (the shell, evals, …). */
  | "write"
  /** Runs every tool without asking (the default). */
  | "yolo";

/** One provider of `auth.providers` (PRT-633): one omfp can log in to, with OAuth or an API key. */
export type AuthProvider = {
  /** A credential authenticates it: a login or key omfp stored, or a key from the environment. */
  authenticated: boolean;
  /** Its login can run here (always `true`). */
  available: boolean;
  /** pi's provider id, e.g. `anthropic`, `openai-codex`: what `auth.login` takes. */
  id: string;
  /** What the API key its login asks for is called, e.g. `Gemini API key`; absent when it logs in with OAuth. */
  keyName?: string;
  /** What the user reads, e.g. `Anthropic (Claude Pro/Max)`. */
  name: string;
};

/** `auth.providers` result (PRT-633): the providers omfp can log in to, in pi's order, the ones with OAuth first. */
export type AuthProviders = {
  providers: AuthProvider[];
};

/**
 * `auth.status` result (PRT-140): how many models pi can use with omfp's credentials, counted on every call, and
 * where an API key goes.
 */
export type AuthStatus = {
  /**
   * omfp's credentials file on the daemon's host, `<data>/pi-agent/auth.json` in pi's `AuthStorage` format (D-35),
   * where an `api_key` credential gives pi an API key.
   */
  keysFile: string;
  /**
   * How many models pi can use: of a provider a credential authenticates (a login or key omfp stored, or a key from
   * the environment) or of a keyless one. `0` on a fresh install, where no thread can run until a login.
   */
  models: number;
};

/** `auth.status` params (PRT-140). */
export type AuthStatusParams = {
  /** Accepted and ignored: the daemon counts the usable models again on every call anyway. */
  recheck?: boolean;
};

/** A model pi can use, as `auth.models` and `thread.models` list it: what selects it, and its name. */
export type AvailableModel = {
  /** Model identifier. Change with `thread.set_model { provider: "<provider>", modelId: "<id>", ... }`. */
  id: string;
  /** Human-readable model name, not a selector. */
  name: string;
  /** Provider identifier. Create with `threads.create { model: "<provider>/<id>", ... }`. */
  provider: string;
  /** Optional catalog note, such as "preset" or "hf cache" (PRT-628). */
  label?: string;
  /** Search tie-breaker from the catalog: lower comes first, and missing means 0 (PRT-628). */
  rank?: number;
  /** What the model is for, in its harness's words (PRT-731). */
  description?: string;
  /** The reasoning levels this model takes, weakest first (PRT-731). Empty or absent: there is none to choose. */
  thinkingLevels?: string[];
  /** The level it runs with when none was chosen, one of `thinkingLevels` (PRT-731). */
  defaultThinkingLevel?: string;
  /** What the account runs when no model was chosen (PRT-731). */
  isDefault?: boolean;
  /** An earlier model its harness still offers but no longer puts first (PRT-731). */
  older?: boolean;
};

/**
 * Discovery result shared by `auth.models` (omfp's credentials, no thread) and `thread.models` (the thread's session).
 */
export type AvailableModels = {
  models: AvailableModel[];
};

/** `thread.bash` params. */
export type BashParams = {
  command: string;
  /** Keep the command and its output out of the model's context. */
  excludeFromContext?: boolean | null;
  threadId: string;
};

/**
 * A colour theme of the UI (UI-510): an official palette mapped onto the Material 3 roles in light and dark,
 * one of omfp's calm palettes for the boring skin (UI-794), one derived from the system accent colour where the web
 * view exposes it (`accent`, UI-512), or the user theme (`matugen`, DMN-1273).
 */
export type BuiltinTheme =
  /** omfp's own palette, cyan to indigo (UI-139; default). */
  | "synth"
  /** Catppuccin: Latte in light, Mocha in dark. */
  | "catppuccin"
  /** Gruvbox light and dark. */
  | "gruvbox"
  /** Tokyo Night: Day in light, Night in dark. */
  | "tokyo-night"
  /** Nord: Snow Storm surfaces in light, Polar Night in dark. */
  | "nord"
  /** Solarized light and dark. */
  | "solarized"
  /** Rosé Pine: Dawn in light, the main variant in dark. */
  | "rose-pine"
  /** Cool neutral grays with a restrained indigo accent (inspired by Linear). */
  | "graphite"
  /** Warm off-white or warm charcoal with a muted blue accent (inspired by Notion). */
  | "paper"
  /** Ivory or warm dark with a terracotta accent (inspired by claude.ai). */
  | "clay"
  /** GitHub's Primer light and dark (MIT-licensed primitives). */
  | "primer"
  /** Follows the system accent colour (macOS); elsewhere Synth. */
  | "accent"
  /** The user theme (DMN-1273: `theme.set`, the theme file matugen writes) over Synth; Synth without one. */
  | "matugen";

/** What the user answered a waiting card (PRT-224). */
export type CardAnswer =
  /** The card's value, any JSON: the tool answers `{"status":"submitted","value":…}`. */
  | {
    kind: "submit";
    value: unknown;
  }
  /** The user declined: the tool answers `{"status":"cancelled"}`. */
  | {
    kind: "cancel";
  };

/** `card.answer` params (PRT-224): the answer to the thread's waiting `omfp_card` call `tool_call_id` (AGT-346). */
export type CardAnswerParams = {
  answer: CardAnswer;
  threadId: string;
  toolCallId: string;
};

/** `windows.check_widget` params (PRT-124, PRT-610). */
export type CheckWidgetParams = {
  /**
   * The widget: `./widgets/<name>`, `omfp:<name>` or a bare `<name>`, resolved in the window's workspace first, then
   * among the user's init file's widgets (DMN-1440).
   */
  widget: string;
  /**
   * The window; default: the most recently focused window showing `workspaceId`, else the most recently focused one,
   * with or without a workspace.
   */
  windowId?: number | null;
  /** The workspace whose widgets come first; default: the one the window shows (none: only the user's widgets). */
  workspaceId?: string | null;
};

/** What closing a thread does with the transient runs its agent started and its running children (DMN-1075, AGT-424). */
export type CloseJobs =
  /** Kill them as `jobs.kill` does and stop the children with their own (`thread.stop` with `cascade`), then close the
   * thread. */
  | "kill"
  /** Leave them running. */
  | "keep";

/** Who registered a command of a window (PRT-122). */
export type CommandSource =
  | "user_init" | "workspace_init"
  /** A workspace or user widget (`widget` names it). */
  | "widget";

/** `thread.compact` params. */
export type CompactParams = {
  instructions?: string | null;
  threadId: string;
};

/** `widgets.compile` params (PRT-225): the source of a card's one-file widget. */
export type CompileWidgetParams = {
  code: string;
};

/** `widgets.compile` result (PRT-225): the ES module, with an inline source map. */
export type CompiledWidget = {
  module: string;
};

/** `fs.complete` params (DMN-1474). */
export type CompletePathParams = {
  /**
   * An absolute path or one starting with `~`: ending with `/`, its children are listed; otherwise the children
   * of its parent starting with its last segment.
   */
  path: string;
  /** Use this workspace's providers instead of the user's. */
  workspaceId?: string;
};

/** The context window's use by the session's current branch. */
export type ContextUsage = {
  /** The normal automatic compaction boundary (DMN-1449), absent when unavailable. */
  compactionThresholdTokens?: number;
  contextWindow: number;
  /** `tokens` as a percentage of `contextWindow`. */
  percent: number;
  tokens: number;
};

/** `widgets.copy` params (DMN-981). */
export type CopyWidgetParams = {
  /** Folder name in `.omfp/widgets/`; default: the widget's own name. */
  name?: string | null;
  /** `omfp:<name>`, a built-in. */
  widget: string;
  workspaceId: string;
};

/** `threads.create` params. */
export type CreateThreadParams = {
  /** The thread's approval mode; default `yolo` (DMN-952). An agent may not set it (DMN-956). */
  approvalMode?: ApprovalMode | null;
  /**
   * A disposable thread (DMN-1400): deleted with its session once a run of its agent settled and nothing waits for
   * it (no dialog, background job or running child); the left column lists it only while it needs the user (UI-1205).
   * Default `false`.
   */
  ephemeral?: boolean | null;
  /** Images of the first message, sent with `prompt`; a first message may be images only (DMN-211). */
  images?: unknown[];
  /** `provider/id`. */
  model?: string | null;
  /**
   * For agents only (AGT-420): the calling agent's own thread, making the new thread its child, nested under it in
   * the left column, in its workspace (`workspace` may be left out), at most `agents.maxDepth` levels below a thread
   * without a parent (`limit_reached` deeper). A window's call with it is `unauthorized`.
   */
  parentThreadId?: string | null;
  /**
   * With `parentThreadId`: windows may show the child but not send it anything (`thread.prompt`, `thread.steer`,
   * `thread.follow_up` and `thread.bash` from a window answer `unauthorized`, AGT-421). Default `true`.
   */
  readOnly?: boolean | null;
  /**
   * First message, sent once the thread is created; when the thread's host cannot start for it (`thread_failed`),
   * the thread is not created (DMN-211).
   */
  prompt?: string | null;
  thinkingLevel?: unknown;
  /** For scripts and agents; without it the title is generated from the conversation (DMN-1070). */
  title?: string | null;
  /**
   * The thread's only tools, by the names the model sees (AGT-500): `[]` gives its agent no tool at all (AGT-501).
   * Exact names of the thread's tools, of the workspace's declared tools or `mcp__<server>__<tool>`; an unknown name
   * is `bad_request`. Absent or `null`: every tool. Fixed for the thread's life; its children and forks inherit it.
   */
  tools?: string[] | null;
  /** Required: `{ "id": … }` for an existing workspace or `{ "new": { "name"?, "link"? } }` for a new one. */
  workspace: ThreadWorkspace;
};

/** `workspaces.create` params (DMN-930). */
export type CreateWorkspaceParams = {
  /** An existing directory to link into the new folder (a symlink named after it) in the same call. */
  link?: string | null;
  /** Unique name; default: the folder name of `link` when given, else `workspace` (made unique). */
  name?: string | null;
};

/** Daemon-wide values that apply without a restart (PRT-231); an absent value is the default. */
export type DaemonSettings = {
  /**
   * How long a thread stays archived before the daemon deletes it (DMN-1061, PRT-231): `<n>m`, `<n>h`, `<n>d` or
   * `<n>w`, or `never` (also `0`) to keep archived threads; absent is `7d`.
   */
  deleteArchivedAfter?: string | null;
  /**
   * How long a hung-up terminal's process group may take to end before the daemon SIGKILLs it (TRM-200, PRT-231),
   * in milliseconds, a whole number from 0; absent is 2000.
   */
  terminalHangUpGraceMs?: number | null;
};

/** Row height and spacing of the UI. */
export type Density = "compact" | "normal";

/**
 * The desktop app's own settings (UI-1100): where it saves downloads and what its pages may use. An absent value is
 * the default; they apply to the windows on this daemon, on the machine showing them.
 */
export type DesktopSettings = {
  /**
   * The folder downloads go to (UI-791): an absolute path, or `~/…` in the home folder; absent is the system's
   * Downloads folder (`~/Downloads` when the system names none).
   */
  downloads?: string | null;
  /**
   * The permissions omfp's own page gets (DMN-182), Electron's names with `microphone` and `camera` for media; absent
   * is `notifications`, `microphone`, `clipboard-read` and `clipboard-sanitized-write`.
   */
  pagePermissions?: string[] | null;
  /** How long a page's popup waits for its widget to show it (UI-698), in seconds (1..=300); absent is 10. */
  popupWait?: number | null;
  /**
   * The permissions the widgets' web pages get (UI-682, UI-1612, UI-1708), the same names. When absent, secure
   * top-level guests can ask for camera and microphone access. Defaults include `clipboard-sanitized-write` and,
   * for composited guests only, `fullscreen`. `automatic-fullscreen` is not a default.
   */
  webPermissions?: string[] | null;
};

/**
 * The native window of an `omfp desktop` window (PRT-460, UI-1231, UI-1232), as its shell made it: the machine and
 * process of the shell (every window of a data directory shares the process) and the window's current title, unique
 * among the windows of the process. The window manager's list of windows finds it by `pid` and `title`; the title
 * follows the window's thread, so read it right before matching.
 */
export type DesktopWindow = {
  /** The host name of the machine the shell runs on. */
  host: string;
  /** The shell's process id. */
  pid: number;
  /** The native window's current title, `<thread or view> — omfp · <n>` or `omfp · <n>` (UI-1231). */
  title: string;
};

/** No params, or the `{}` result. */
export type Empty = Record<string, never>;

/**
 * `jobs.enable` params (PRT-350): overrides the declared job's `enabled` in the daemon's memory until the job's
 * declaration changes or the daemon restarts; nothing is written.
 */
export type EnableJobParams = {
  enabled: boolean;
  name: string;
  workspaceId: string;
};

/** The `error` of a failed response. */
export type ErrorBody = {
  code: ErrorCode;
  details?: unknown;
  message: string;
};

/** Error codes; a closed set. */
/** Every error code, written once: the type of a code and the check of one both come from this list. */
export const ERROR_CODES = [
  "unauthorized",
  "bad_request",
  "not_found",
  "conflict",
  "already_resolved",
  "limit_reached",
  "version_mismatch",
  "thread_failed",
  "internal",
  // The agent side refused or failed (the name is the omp era's, kept on the wire): pi refused a prompt or a model
  // change, a login failed, a plugin's call failed (the live voice).
  "omp_error",
  "unsupported",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** Whether `code` is an error code of the protocol. */
export function isErrorCode(code: unknown): code is ErrorCode {
  return ERROR_CODES.some((known) => known === code);
}

/** A file found by `workspaces.find_file` (DMN-1472). */
export type FileCandidate = {
  match: FileMatch;
  /** A tool card of the given thread names the file. */
  mentioned?: boolean;
  /** Relative to the workspace folder (what `workspaces.read_file` takes). */
  path: string;
  /** The name of the provider-managed tree holding the file, as in `FileContent`. */
  root?: string | null;
};

/** The result of `workspaces.find_file` (DMN-1472): the candidates, best first. */
export type FileCandidates = {
  /** At most 50. */
  candidates: FileCandidate[];
  /** More files matched than were returned. */
  truncated?: boolean;
};

/** A file of a workspace (DMN-1471). */
export type FileContent = {
  /**
   * `text`: the text (its first 2 MiB, cut at a line end, when `truncated`); `image`: the bytes in base64 (absent
   * over 8 MiB); absent for `binary` and when `unchanged`.
   */
  content?: string | null;
  /** Hex SHA-1 of the file's bytes: the `expectedHash` of `workspaces.write_file`. */
  hash: string;
  /**
   * The file's text at its provider's base revision; absent for a file the base lacks (new, untracked), for
   * binary, truncated or `unchanged` files and outside provider-managed trees.
   */
  base?: string | null;
  /**
   * For a text or an image: the hex SHA-1 of its bytes at its provider's base revision (DMN-1473), an image's whatever
   * its size; absent for a file the base lacks, for binary and truncated text files, when `unchanged` and
   * outside provider-managed trees.
   */
  baseHash?: string | null;
  kind: FileKind;
  /** The MIME type of an image. */
  mime?: string | null;
  /**
   * The file is outside the workspace folder, read by its absolute path (DMN-310, PRT-620): read-only,
   * `workspaces.write_file` refuses it (DMN-313).
   */
  outside?: boolean;
  /**
   * Relative to the workspace folder, `..` resolved (symbolic links kept as they are); for a file `outside` the
   * folder, the absolute path, `..` resolved.
   */
  path: string;
  /**
   * The physical root folder's name of the provider-managed tree holding the file (DMN-1471, DMN-1475); absent
   * without a claiming provider or when `unchanged`.
   */
  root?: string | null;
  /** Size in bytes. */
  size: number;
  /** The text was cut (DMN-1471's cap). */
  truncated?: boolean;
  /** The `knownHash` of the request still matches: no `content`, no `base` and no `baseHash`. */
  unchanged?: boolean;
};

/** One runtime error a window shows of an init file (UI-304). */
export type FileErrorReport = {
  /** `user` for the user's init file, else `.omfp/init.ts`. */
  file: string;
  /** The error as the window shows it: a compile error with `file:line:column`, a throw, a render or layout error. */
  message: string;
};

/** What a file of a workspace holds, as `workspaces.read_file` shows it (DMN-1471). */
export type FileKind =
  /** UTF-8 text without NUL bytes. */
  | "text"
  /** An image by its extension (`png`, `jpg`, `jpeg`, `gif`, `webp`, `avif`, `bmp`, `ico`, `svg`). */
  | "image"
  /** Anything else: named, never shown. */
  | "binary";

/** How a candidate of `workspaces.find_file` matches the query (DMN-1472), best first. */
export type FileMatch =
  /** The query is the file's path relative to the workspace folder or to its version control root. */
  | "exact"
  /** The file's path ends with the query, which has a `/`. */
  | "suffix"
  /** The file's name is the query's last component. */
  | "basename"
  /** The query's non-whitespace characters are a case-insensitive subsequence of the workspace-relative path. */
  | "fuzzy";

/** The result of `workspaces.write_file` (DMN-090). */
export type FileWritten = {
  /** Hex SHA-1 of the written bytes. */
  hash: string;
  /** Relative to the workspace folder. */
  path: string;
  size: number;
};

/** `workspaces.find_file` params (DMN-1472). */
export type FindFileParams = {
  /** Search every eligible workspace file before applying the result limit; empty query lists candidates. */
  fuzzy?: boolean;
  /** A bare/partial path, or with `fuzzy`, a case-insensitive subsequence of a workspace-relative path. */
  query: string;
  /** A thread of the workspace: files its tool cards name rank first among candidates of the same match. */
  threadId?: string | null;
  workspaceId: string;
};

/** CSS `font-family` values overriding the font tokens; absent ones keep the theme's. */
export type FontSettings = {
  code?: string | null;
  prose?: string | null;
  ui?: string | null;
};

/** `threads.fork` params. */
export type ForkParams = {
  /**
   * Fork history through this message entry of the source's session (the tool results answering it kept too); the
   * whole session when absent.
   */
  entryId?: string | null;
  threadId: string;
};

/** `system.hello`: first frame of every connection (PRT-001). */
export type HelloParams = {
  /** Accept the per-agent unsupported error (PRT-638). */
  agentVersion?: 1;
  /** Accept image URLs instead of inline data in thread topics (DMN-1697). */
  imageUrls?: boolean;
  /** Client name, recorded as provenance, e.g. `omfp/web`. */
  client: string;
  /** Protocol version the client speaks (PRT-004). */
  protocol: number;
  /** The daemon's access token (PRT-002). */
  token: string;
};

/** `system.hello` result (PRT-005). */
export type HelloResult = {
  /**
   * Number of this connection, unique while the daemon runs: the `caller.window` plugin methods see for its calls.
   */
  connection: number;
  /** Daemon version. */
  daemon: string;
  /**
   * Path under which this daemon serves the raw bytes of workspace files to this client (`/files/<key>`, DMN-250,
   * PRT-150): `<fileBase>/<workspaceId>/<path>`.
   */
  fileBase: string;
  /**
   * Every method this daemon answers, as `system.hello` found its registry: a client hides what calls a method missing
   * here and never calls it.
   */
  methods: string[];
  /** The agent runtime's version, `pi <version>` (PRT-005); the field keeps its omp-era name. */
  omp: string;
  protocol: number;
  warnings: string[];
  /** Path under which this daemon serves widget modules to this client (`/widgets/<key>`, DMN-972). */
  widgetBase: string;
};

/** Change on the `index` topic. */
export type IndexEvent =
  | {
    kind: "workspace_upserted";
    workspace: Workspace;
  }
  | {
    kind: "workspace_removed";
    workspaceId: string;
  }
  | {
    kind: "thread_upserted";
    thread: ThreadSummary;
  }
  | {
    kind: "thread_removed";
    threadId: string;
  }
  /** The user's theme changed (DMN-1273). */
  | {
    kind: "theme_changed";
    theme: Theme;
  }
  /**
   * The effective settings changed (the user's init file loaded again, `settings.set`, UI-097): replaces
   * `settings`.
   */
  | {
    kind: "settings_changed";
    settings: Settings;
  }
  /** The window modules the user's init file loads (`ctx.window.load`) or their files changed: replaces `init`. */
  | {
    init?: string | null;
    kind: "init_changed";
  }
  /** The widgets the user host declares, or their files, changed (PRT-470, DMN-1290): replaces `widgets`. */
  | {
    kind: "widgets_changed";
    widgets: WidgetInfo[];
  }
  /**
   * The daemon counted the models pi can use and found another count (PRT-141): replaces `models`.
   */
  | {
    kind: "models_changed";
    models: number;
  }
  /** A login started, its flow moved on (its page, a progress message) or it ended (DMN-290): replaces `login`. */
  | {
    kind: "login_changed";
    login?: LoginActivity | null;
  }
  /** Another web bundle is served, or an update waits for a restart (PRT-670): replaces `release`. */
  | {
    kind: "release_changed";
    release: ReleaseStatus | null;
  };

/** What a window needs to know of updates (PRT-670). */
export type ReleaseStatus = {
  /** The update that waits until the daemon may restart; its title, `null` for a return to the installed version. */
  pending: { title: string | null } | null;
  /** The mark of the page the daemon serves now: a window showing another one is outdated. `null` when unmarked. */
  web: string | null;
};

/** Where a release's program came from, as `omfp evolve` established it (PRT-758). */
export type ReleaseSource = {
  /** The commit the release was made from; `null` for a folder that was no checkout. */
  commit: string | null;
  /** Whether the installation's trunk contained that commit, with nothing edited beside it. `false` is a trial. */
  landed: boolean;
};

/** A version of omfp made over the installed one (D-41). */
export type ReleaseInfo = {
  /** ISO 8601. */
  createdAt: string;
  id: string;
  /** Absent for a release made where no trunk is named, and for one made before releases said it (PRT-758). */
  source?: ReleaseSource;
  title: string;
};

/** What became of a head of the trunk on this installation (PRT-756). */
export type TrunkOutcome =
  /** The release holding the head's program was applied: it runs, or waits for its restart. */
  | { kind: "applied"; release: string }
  /** The installed version is that head. */
  | { kind: "installation" }
  /** The head makes no release over this installation: a full install is due, or its sources do not pass. */
  | { kind: "blocked"; reason: string }
  /** It failed otherwise; after three attempts it is left until the head or the installation changes. */
  | { kind: "failed"; attempts: number; reason: string };

/** How the daemon follows the trunk its installation names (D-43, PRT-756). */
export type TrunkStatus =
  | {
      kind: "following";
      /** When `head` was dealt with, ISO 8601; `null` before the first. */
      at: string | null;
      /** Why the trunk could not be read at the last look; `null` when it could, and before the first look. */
      error: string | null;
      /** The last head of the trunk dealt with, a commit; `null` before the first. */
      head: string | null;
      outcome: TrunkOutcome | null;
      ref: string;
      /** The trunk's address, without a name or password it may hold. */
      url: string;
    }
  /** `installation.json` does not fit: nothing is followed until it is corrected. */
  | { kind: "misconfigured"; problem: string };

/** The installed version beside the one that runs, as the last look found it (PRT-757). */
export type InstallationStatus = {
  /** The digest of the installation the installed command names; `null` when it did not say. */
  installed: string | null;
  /** The digest of the installation this daemon was started from. */
  launched: string;
  /** Whether the daemon leaves for the installed one once nothing runs. */
  pending: boolean;
  /** Why nothing is adopted, in words; `null` when nothing stands in the way. */
  problem: string | null;
};

/** Result of `releases.list`, `releases.apply`, `releases.undo` and `releases.follow` (PRT-671). */
export type ReleasesState = {
  /** The release chosen; `null` is the installed version. */
  current: string | null;
  /** Present once a daemon run as a service has asked its installed command (PRT-757). */
  installation?: InstallationStatus;
  /** Where `releases.undo` goes; `null` is the installed version. */
  previous: string | null;
  /** The release last taken back because it did not run. */
  problem: { message: string; release: string } | null;
  /** The newest first. */
  releases: ReleaseInfo[];
  /** Present where the installation's own daemon finds an `installation.json` (PRT-756). */
  trunk?: TrunkStatus;
  /** Whether `current` still waits for the daemon's restart. */
  waiting: boolean;
};

/** State of the `index` topic. */
export type IndexSnapshot = {
  /**
   * The version of the window modules the user's init file loads (`ctx.window.load`, served under the widget base
   * with their files); `null` when it loads none and did not fail.
   */
  init?: string | null;
  /** The login running now (DMN-290), whichever connection started it; `null` when none runs. */
  login?: LoginActivity | null;
  /**
   * How many models pi can use (PRT-141, `auth.status`); `null` until the daemon counted them, which the first
   * `auth.status` does, then every `auth.status` and every login or logout again.
   */
  models?: number | null;
  /** The page served and a waiting update (PRT-670); missing or `null` before the daemon knows. */
  release?: ReleaseStatus | null;
  settings: Settings;
  theme: Theme;
  threads: ThreadSummary[];
  /**
   * The widgets the user's init file declares in the user host (DMN-1290), `source: "user"`, served under the `user`
   * scope: what a view resolves `omfp:<name>` and `<name>` to when the workspace declares none (UI-1120). Missing
   * reads as none.
   */
  widgets?: WidgetInfo[];
  workspaces: Workspace[];
};

/** Answer to an interactive request: exactly one of `value`, `confirmed`, `cancelled` (always true), `answers` or `data`. */
export type InteractionResponse =
  | {
    value: string;
  }
  | {
    confirmed: boolean;
  }
  | {
    cancelled: true;
  }
  | {
    answers: unknown[];
  }
  | {
    data: Record<string, unknown>;
  };

/** A workspace's declared jobs at a glance, on the `index` topic (PRT-210). */
export type JobCounts = {
  /** The jobs' declarations have errors (`JobsState.error`). */
  error: boolean;
  /** Enabled jobs whose last run failed. */
  failing: number;
  manual: number;
  running: number;
  schedule: number;
  service: number;
  total: number;
};

/** `jobs.run` params (PRT-204): one declared job of a workspace. */
export type JobNameParams = {
  job: string;
  workspaceId: string;
};

/** `jobs.output` result (PRT-353): a job as an agent reads it. */
export type JobOutput = {
  command: string;
  /** `null` while it runs or when a signal ended it. */
  exitCode: number | null;
  jobId: string;
  /** The label its agent gave it (`job_start`'s `name`). */
  name?: string | null;
  /** Older lines left out of `output`. */
  omittedLines: number;
  /** Its newest lines (both streams, in order) joined by line breaks, at most `maxChars` characters. */
  output: string;
  signal: number | null;
  /** `completed` on exit 0, `failed` on another exit or a signal, `cancelled` when killed (PRT-351). */
  state: "running" | "completed" | "failed" | "cancelled";
};

/** `jobs.output` params (PRT-353). */
export type JobOutputParams = {
  jobId: string;
  /** Default 16000. */
  maxChars?: number | null;
};

/** Params naming one job. */
export type JobRef = {
  jobId: string;
};

/** `jobs.runs` result (PRT-203): newest first. */
export type JobRuns = {
  /** Older runs exist. */
  more: boolean;
  runs: RunInfo[];
};

/** `jobs.runs` params (PRT-203). */
export type JobRunsParams = {
  /** Only runs started before this run id. */
  before?: string | null;
  /** The declared job's name. */
  job: string;
  /** Defaults to 20, capped at 50. */
  limit?: number | null;
  workspaceId: string;
};

/** A workspace shortcut. Use canonical OMFP tokens. Replacing an existing chord requires its exact command ID. */
export type PaletteShortcut = {
  readonly mode: "normal" | "view" | "threads" | "insert";
  readonly keys: string;
  readonly replaces?: string;
};

/** A named preset for one registered command. Its full name in the command line is quick.<id>. */
export type PaletteItem = {
  readonly id: string;
  readonly title: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly keywords?: readonly string[];
  readonly pinned?: boolean;
  readonly shortcuts?: readonly PaletteShortcut[];
};

/** A revision belongs to one workspace. Undo swaps the last two configurations under a fresh revision. */
export type PaletteData = {
  readonly revision: string;
  readonly actions: readonly PaletteItem[];
  readonly canUndo: boolean;
};

/** Query available commands by name or binding. Results show at most 40 at a time. */
export type PaletteListParams = {
  readonly workspaceId: string;
  readonly query?: string;
  readonly offset?: number;
};

/** Command metadata from one window. Excludes preset arguments, drafts and implementation code. */
export type PaletteCommand = {
  readonly id: string;
  readonly title: string;
  readonly aliases: readonly string[];
  readonly keys: readonly { readonly keys: string; readonly mode: KeymapMode }[];
};

/** The current actions plus the last focused compatible window, if one is reporting. */
export type PaletteList = PaletteData & {
  readonly window: { readonly windowId: number; readonly commands: readonly PaletteCommand[]; readonly total: number } | null;
};

/** Put replaces one entire action by id. Remove, reset and undo are explicit operations. */
export type PaletteOperation =
  | { readonly kind: "put"; readonly action: PaletteItem }
  | { readonly kind: "remove"; readonly id: string }
  | { readonly kind: "reset" }
  | { readonly kind: "undo" };

/** Supply the workspace's most recent palette.list revision as expected. No command runs during an edit. */
export type PaletteEditParams = {
  readonly workspaceId: string;
  readonly expected: string;
  readonly change: PaletteOperation;
};

/** One key binding over the defaults (UI-097): the user's `ctx.keys.bind` (DMN-1272) or a `settings.set` one. */
export type KeymapEntry = {
  /** Arguments passed to the command. */
  args?: string[];
  /** Command id; `""` removes the default binding of `keys`. */
  command: string;
  /** Key sequence, e.g. `g g`, `Ctrl-d`, `Space n`. */
  keys: string;
  mode: KeymapMode;
};

/** The keymap mode a binding belongs to: `normal` (the layer Threads and View mode share), `threads`, `view`, `insert` or `cmdline`. */
export type KeymapMode = "normal" | "threads" | "view" | "insert" | "cmdline";

/** `thread.label` params. */
export type LabelParams = {
  entryId: string;
  /** The label is cleared when absent. */
  label?: string | null;
  threadId: string;
};

/** `threads.list` params (PRT-400). */
export type ListThreadsParams = {
  /** Archived threads too (default `false`). */
  includeArchived?: boolean;
  /** Only the threads of this workspace (an unknown one lists none). */
  workspaceId?: string | null;
};

/** `windows.list` params (PRT-123). */
export type ListWindowsParams = {
  /** Only the windows showing this workspace; every window when absent. */
  workspaceId?: string | null;
};

/** `auth.login` result (PRT-130): omfp stored the provider's credential. */
export type LoggedIn = {
  /** The provider's name, as `auth.providers` gives it. */
  name: string;
  providerId: string;
};

/** `auth.logout` result (PRT-133). */
export type LoggedOut = {
  providerId: string;
  /**
   * What still authenticates the provider once they are gone, as pi names it (e.g. an environment variable);
   * `null` when nothing does.
   */
  remainingSource?: string | null;
  /** How many stored credentials (logins and stored keys) of the provider were removed. */
  removed: number;
};

/**
 * The login running now, as every window sees it on the `index` topic (DMN-290): which provider, and the latest of
 * its flow, so a window that did not start it can show it (an agent's `auth.login`, another window's).
 */
export type LoginActivity = {
  /** What the provider's page asks of the user, as pi's login flow words it; `null` when it says nothing. */
  instructions?: string | null;
  /** The provider's name, as `auth.providers` gives it. */
  name: string;
  /** The provider's sign-in notice, separate from progress (PRT-629). */
  notice?: LoginNotice;
  /** The flow's latest progress message (its `login_progress`); `null` before the first. */
  progress?: string | null;
  providerId: string;
  /** The provider's page the flow asks to open (its `login_url`); `null` until it asked. */
  url?: string | null;
};

/** A provider's sign-in notice and links (PRT-629). */
export type LoginNotice = {
  message: string;
  links: readonly { label?: string; url: string }[];
};

/** `auth.login_cancel` result (PRT-132). */
export type LoginCancelled = {
  /** The provider whose login was cancelled; `null` when none ran. */
  providerId?: string | null;
};

/** `mcp.call` params (PRT-435). */
export type McpCallParams = {
  /** The tool's arguments, an object; none sends `{}`. */
  arguments?: Record<string, unknown> | null;
  server: string;
  tool: string;
  workspaceId: string;
};

/** `mcp.call` result (PRT-435): the server's `tools/call` result. */
export type McpCallResult = {
  /** The result's content blocks (`{ type: "text", text }`, `image`, `audio`, `resource_link`, `resource`), as sent. */
  content: unknown[];
  /** The tool reported a failure (the call itself went through). */
  isError: boolean;
  structuredContent?: unknown;
};

/** `thread.mcp_reconnect` params (PRT-432). */
export type McpReconnectParams = {
  /** The server checked again after the restart; without it every checkable server is. */
  name?: string | null;
  threadId: string;
};

/** One MCP server configured for the workspace (PRT-433). */
export type McpServer = {
  /** Enabled: its threads connect it and `mcp.test` can start it. */
  checkable: boolean;
  /** Why it failed (`failed`): pi's error, a stdio server's stderr tail after it. */
  error?: string | null;
  name: string;
  source: McpSource;
  state: McpState;
  /** The command of a stdio server (with its arguments), or the URL of a remote one without its query and user info. */
  target: string;
  /** `mcp.test` started the server for this answer (PRT-500): `state` is its outcome, not a thread's. */
  tested?: boolean | null;
  /** The names of the tools it listed, in order: `mcp.test` only (PRT-500). */
  toolNames?: string[] | null;
  /** Tools the server listed (`connected`). */
  tools?: number | null;
  transport: McpTransport;
};

/** `workspaces.mcp_servers`, `thread.mcp_servers`, `thread.mcp_reconnect` and `mcp.test` result (PRT-430..PRT-432, PRT-500). */
export type McpServers = {
  /** pi's project config of the workspace, `<workspace>/.pi/mcp.json`, whether it exists or not. */
  projectConfig: string;
  /** The thread's host runs: its servers' states are its session's. `false` without a thread. */
  running: boolean;
  /**
   * In precedence order (the first definition of a name wins): `.pi/mcp.json`, the workspace's `mcp.json` and
   * `.mcp.json`, the init files' `ctx.mcp.define`, then the daemon's `<data>/pi-agent/mcp.json`.
   */
  servers: McpServer[];
  /** The thread whose session reported the states; `null` for `workspaces.mcp_servers` and `mcp.test`. */
  threadId?: string | null;
  workspaceId: string;
};

/** Where a server is defined. */
export type McpSource = {
  /** Absolute path of the config file, or of the init file declaring it (`omfp`). */
  path: string;
  /**
   * Whose config it is: `pi` (pi's `.pi/mcp.json` or the daemon's `mcp.json`), `mcp` (the workspace's `mcp.json`),
   * `claude` (`.mcp.json`) or `omfp` (an init file's `ctx.mcp.define`, `path` naming it).
   */
  tool: string;
  /** The path relative to the workspace folder when the file is in it (a workspace file the UI can open). */
  workspacePath?: string | null;
};

/** A server's state as the daemon knows it (PRT-433, DMN-1650). */
export type McpState =
  /** Configured and enabled, not tried: no thread, or the thread is not running. */
  | "configured"
  /** The thread's session started it and waits for its `initialize` and `tools/list` answers. */
  | "connecting"
  /** It answered `initialize` and listed its tools. */
  | "connected"
  /** It could not start, answer or list its tools, or its connection closed: see `error`. */
  | "failed"
  /** `enabled: false`: pi does not load it. */
  | "disabled";

/** One tool of an MCP server, as its `tools/list` describes it. */
export type McpTool = {
  /** Hints such as `readOnlyHint` or `destructiveHint`, as the server sends them. */
  annotations?: unknown;
  description?: string | null;
  /** The JSON Schema of the tool's `arguments`. */
  inputSchema: unknown;
  name: string;
  /** The JSON Schema of the tool's `structuredContent`, when the server declares one. */
  outputSchema?: unknown;
  title?: string | null;
};

/** `mcp.tools` result (PRT-434): every tool the server lists, in its order. */
export type McpTools = {
  server: string;
  tools: McpTool[];
  workspaceId: string;
};

/** `mcp.tools` params (PRT-434). */
/** `mcp.test` params (PRT-500). */
export type McpTestParams = {
  /** The server to test; without it every enabled server is. */
  name?: string | null;
  /** How long each server gets to answer `initialize` and `tools/list`, 1..600; default its entry's `timeout`, else 60. */
  timeoutSeconds?: number | null;
  workspaceId: string;
};

export type McpToolsParams = {
  /** The server's name in the workspace's MCP config. */
  server: string;
  workspaceId: string;
};

/** How a session talks to a server: `stdio` (a command) or `http` (a URL); `sse` is never sent now. */
export type McpTransport = "stdio" | "http" | "sse";

/** `thread.steer` / `thread.follow_up` params. */
export type MessageParams = {
  images?: unknown[];
  text: string;
  threadId: string;
};

/** `thread.steer` params (PRT-622). */
export type SteerParams = MessageParams & {
  /** Queue the text literally, only if an agent turn is already running. */
  onlyWhileRunning?: boolean;
};

/** How much the UI animates (UI-145); `prefers-reduced-motion: reduce` caps it at `none`. */
export type Motion =
  /** Every effect of the motion catalogue (default). */
  | "full"
  /** State indicators and short UI feedback only, with a steady caret. */
  | "reduced"
  /** No animation or transition. */
  | "none";

/** `views.mount` params (DMN-1275): exactly one of `widget` and `code`; `panel` excludes `view` and `place`. */
export type MountParams = {
  /**
   * The source of a component (TSX), a live widget kept in the daemon's data folder
   * (`<data>/mounts/<workspaceId>/<id>/index.tsx`), never in the workspace.
   */
  code?: string | null;
  /**
   * The mount id, a widget name (letters, digits, `_`, `-`, `.` not first): the node's `instance` prop, the panel
   * id, and the folder `code` is written to.
   */
  id: string;
  /** Mount as a floating panel over every view (`panels.<id>`) instead. */
  panel?: boolean;
  /** Where in the view (default: the `side` tabs when the view has them, else the end). */
  place?: MountPlace | null;
  /** The widget's props; `instance` is always the mount id. */
  props?: Record<string, unknown> | null;
  /** The view to mount into (default: the default view); a new id creates a view showing only the widget. */
  view?: string | null;
  /** A widget reference (`./widgets/<name>`, `omfp:<name>`); a bare name means `./widgets/<name>`. */
  widget?: string | null;
  workspaceId: string;
};

/** Where `views.mount` puts a widget in a view (DMN-1275). */
export type MountPlace =
  /** A tab of the view's `tabs` container whose `id` prop is `side`. */
  | "side_tab"
  /** A tab of the view's `tabs` container whose `id` prop is `main`, after the conversation. */
  | "main_tab"
  /** The end of the view's root container. */
  | "end";

/** `views.mount_update` params (AGT-062). */
export type MountUpdateParams = {
  /** New source of `.omfp/widgets/<id>/index.tsx`, for a mount of `./widgets/<id>`. */
  code?: string | null;
  id: string;
  /** Merged into the node's props; a `null` value deletes the prop. */
  props?: Record<string, unknown> | null;
  workspaceId: string;
};

/** `views.mount` and `views.mount_update` result (DMN-1275, AGT-062). */
export type Mounted = {
  id: string;
  /** Whether it is the floating panel `id`. */
  panel: boolean;
  /** The widget reference the node renders. */
  reference: string;
  /** Whether a node of this mount id existed before, or the mount's code folder did (its code was replaced). */
  replaced: boolean;
  /** The view showing it; `null` for a floating panel. */
  view?: string | null;
};

/** `thread.navigate` params. */
export type NavigateParams = {
  entryId: string;
  /** Instructions for the summary. */
  instructions?: string | null;
  /** Summarize the branch being left. */
  summarize?: boolean | null;
  threadId: string;
};

/** When the UI shows system notifications (UI-096). */
export type NotificationMode =
  | "always" | "never"
  /** Only while the window has no focus (default). */
  | "background";

/**
 * `notify.send` params (PRT-240): text only; a press opens `url` (a path of the daemon's UI, e.g.
 * `/app/Home/messaggi`), else the thread `threadId`, else the window.
 */
export type NotifySendParams = {
  /** At most 500 characters. */
  body: string;
  /** A newer notification with the same tag replaces this one, on every device. */
  tag?: string | null;
  /** The thread it is about: pressing the notification selects it. */
  threadId?: string | null;
  /** At most 100 characters. */
  title: string;
  urgency?: Urgency | null;
  /** Where pressing the notification goes: a path of the daemon's UI starting with `/`. */
  url?: string | null;
};

/** What `notify.send` reached (PRT-240): an omfp window, and how many devices the push went to. */
export type NotifySent = {
  /** The devices the push was sent to. */
  devices: number;
  /** An omfp window shows it (a notice, or a system notification while it has no focus). */
  window: boolean;
};

/** `fs.complete` result: directories sorted by name, at most 200. */
export type PathCompletions = {
  entries: PathEntry[];
};

/** A child directory on the daemon host, offered while typing a path (DMN-1474). */
export type PathEntry = {
  /** The directory is a version control root, according to the first claiming provider. */
  isVcsRoot: boolean;
  name: string;
  /** Absolute path, `~` expanded. */
  path: string;
};

/** A position in a topic's event stream. */
export type Position = {
  epoch: string;
  seq: number;
};

/**
 * Params of the workspace method `prompts.predict_word_feedback` (UI-177): a shown completion the user accepted or
 * typed past. Not a protocol method: a plugin declares it (`ctx.methods`, `@omfp/flavor`'s `predict`), the composer
 * calls it through `workspace.call`.
 */
export type PredictWordFeedbackParams = {
  accepted: boolean;
  cursor: number;
  /** The completion shown (a `PredictedWord.suffix`). */
  suggestion: string;
  /** The text and caret the completion was predicted for. */
  text: string;
};

/**
 * Params of the workspace method `prompts.predict_word` (UI-175): the composer's text and its caret. Not a protocol
 * method: a plugin declares it (`ctx.methods`), the composer calls it through `workspace.call` when its workspace
 * declares it (`ViewsState.methods`).
 */
export type PredictWordParams = {
  /** The caret, in UTF-16 code units of `text` (a JavaScript string index). */
  cursor: number;
  text: string;
};

/** Result of the workspace method `prompts.predict_word` (UI-175). */
export type PredictedWord = {
  /** The characters completing the word that ends at the caret; `null` when no completion applies. */
  suffix?: string | null;
};

/** How a prompt sent while the agent is busy is queued. */
export type PromptBehavior = "steer" | "followUp";

/** `prompts.history` result (PRT-127). */
export type PromptHistory = {
  /** The given thread's prompts, then the given workspace's, then the others; newest first within each. */
  prompts: PromptHistoryEntry[];
};

/** One prompt of the history (PRT-127, DMN-216): each text once, with its latest submission. */
export type PromptHistoryEntry = {
  /** When it was last sent (Unix milliseconds). */
  at: number;
  text: string;
  /** The thread it was last sent to. */
  threadId: string;
  /** That thread's workspace when it was sent. */
  workspaceId: string;
};

/** `prompts.history` params (PRT-127): the prompts the user sent from omfp, ranked for one composer. */
export type PromptHistoryParams = {
  /** At most this many prompts; default 100, capped at 1000. */
  limit?: number | null;
  /** Only prompts containing this text, case-insensitive (ASCII); absent or empty: all. */
  query?: string | null;
  /** Ranks this thread's prompts first (it filters nothing). */
  threadId?: string | null;
  /** Ranks this workspace's prompts next (it filters nothing). */
  workspaceId?: string | null;
};

/** `thread.prompt` params. */
export type PromptParams = {
  behavior?: PromptBehavior | null;
  images?: unknown[];
  text: string;
  threadId: string;
};

/** `thread.prompt` and `thread.resume` result, sent once pi accepted the prompt, before its run ends. */
export type PromptResult = {
  /**
   * `false` when no run of the agent follows: pi handled the prompt itself (a `/` command) or it was a `!command`,
   * answered once the command ended.
   */
  agentInvoked: boolean;
  /** A fresh id of this prompt. */
  promptId: string;
};

/** Who created an entity. */
export type Provenance = {
  /** `client` of the creating connection's `system.hello`. */
  client?: string | null;
  createdBy: CreatedBy;
};

/** `auth.login` and `auth.logout` params: the provider's pi id (PRT-130, PRT-133). */
export type ProviderRef = {
  providerId: string;
};

/** A device the daemon pushes to (PRT-243). */
export type PushDevice = {
  /** When it subscribed, in milliseconds since the epoch. */
  createdAt: number;
  endpoint: string;
  label?: string | null;
};

/** `push.devices` result (PRT-243), the newest first. */
export type PushDevices = {
  devices: PushDevice[];
};

/**
 * `push.key` result (PRT-241): the daemon's VAPID public key, the uncompressed P-256 point in unpadded base64url,
 * the `applicationServerKey` of `PushManager.subscribe`.
 */
export type PushKey = {
  publicKey: string;
};

/** `push.subscribe` params (PRT-242): a device's push subscription; the same endpoint again replaces it. */
export type PushSubscribeParams = {
  /** The push service's URL for this device (`https:`). */
  endpoint: string;
  keys: PushSubscriptionKeys;
  /** What the device is, for `push.devices` (e.g. the browser's user agent). */
  label?: string | null;
};

/** A push subscription's keys, as `PushSubscription.toJSON().keys` gives them (unpadded base64url). */
export type PushSubscriptionKeys = {
  /** The device's 16-byte authentication secret. */
  auth: string;
  /** The device's P-256 public key, uncompressed. */
  p256dh: string;
};

/** `push.unsubscribe` params (PRT-242). */
export type PushUnsubscribeParams = {
  endpoint: string;
};

/** `thread.queue.remove` / `thread.queue.promote` params. */
export type QueueMessageParams = {
  /** Text of the queued message. */
  message: string;
  queue?: unknown;
  threadId: string;
};

/** `windows.run` result (PRT-124). */
export type RanInWindow = {
  /** The id of the command the name resolved to. */
  command: string;
  /** The window that ran it. */
  windowId: number;
};

/** `workspaces.reload_init` params (PRT-330): one workspace, or every workspace without one. */
export type ReloadInitParams = {
  workspaceId?: string | null;
};

/** `workspaces.reload_init` result (PRT-330). */
export type ReloadedInit = {
  /** One entry per workspace whose init files were evaluated again. */
  workspaces: ReloadedWorkspace[];
};

/** One workspace's init files evaluated again (PRT-330). */
export type ReloadedWorkspace = {
  /** The init files that failed to load, with their error (`<file>:<line>:<column>: …` when it has a position). */
  errors: { file: string; message: string }[];
  /** The init files that loaded, in load order (absolute paths). */
  loaded: string[];
  workspaceId: string;
};

/** `workspaces.read_file` params (DMN-1471). */
export type ReadFileParams = {
  /**
   * The `hash` the client already shows: while the file still has it, the result is `unchanged` and carries
   * neither its content nor its base text.
   */
  knownHash?: string | null;
  /**
   * With `knownHash`: the `baseHash` the client shows (`""` for none); `unchanged` also needs the file's
   * base hash to be the same (DMN-1471).
   */
  knownBaseHash?: string | null;
  /**
   * Relative to the workspace folder, or absolute inside the workspace folder.
   */
  path: string;
  workspaceId: string;
};

/**
 * How many hidden threads a window keeps followed (UI-996): at most a number (0..=100; 0 keeps none), or `"all"`,
 * every thread shown in the window until it is closed or reloaded.
 */
export type RecentThreads = number | AllThreads;

/** `workspaces.remove` params (DMN-028). */
export type RemoveWorkspaceParams = {
  workspaceId: string;
};

/** `threads.reorder` params (PRT-171): where a thread goes in the left column, in its workspace or another one. */
export type ReorderThreadParams = {
  /** The thread of that workspace it goes just before; absent: last. */
  beforeId?: string | null;
  threadId: string;
  /** The workspace it goes to; absent: its own. Another one moves the thread there (DMN-282). */
  workspaceId?: string | null;
};

/** `workspaces.reorder` params (PRT-170): where a workspace goes in the left column. */
export type ReorderWorkspaceParams = {
  /** The workspace it goes just before; absent: last. */
  beforeId?: string | null;
  workspaceId: string;
};

/** `widgets.report` params (PRT-043, AGT-026): what this connection's window shows of a workspace's own widgets. */
export type ReportWidgetsParams = {
  /** The runtime errors the window shows of init files (UI-304); absent means none. */
  fileErrors?: FileErrorReport[];
  /** The position of `views/<workspaceId>` the window rendered; `null` before that topic arrived. */
  views?: Position | null;
  /** Every workspace and user widget instance of the view the window shows (built-ins are not reported). */
  widgets: WidgetReport[];
  /** What else the window shows (PRT-122): its thread, views, commands; absent from clients that do not report it. */
  window?: WindowReport | null;
  /** The workspace whose view the window shows; `null` when it shows none. */
  workspaceId?: string | null;
};

/** `interaction.respond` params (DMN-051). */
export type RespondParams = {
  interactionId: string;
  response: InteractionResponse;
  threadId: string;
};

/** Why a window did not run a command (PRT-124). */
export type RunFailure =
  /** No command answers to the name in the global scope. */
  | "unknown"
  /** The command is registered but disabled now. */
  | "disabled"
  /** It threw, rejected or reported an error. */
  | "failed";

/** `windows.run` params (PRT-124). */
export type RunInWindowParams = {
  args?: string[];
  /** A command id or alias registered in the window (`view.switch`, `view`), run in the global scope. */
  command: string;
  /** The window; default: the most recently focused window showing `workspaceId` (any window without it). */
  windowId?: number | null;
  workspaceId?: string | null;
};

/** `threads.search` params (DMN-076). */
export type SearchThreadsParams = {
  /** Case-insensitive substring of the conversation text; shorter than 2 characters finds nothing. */
  query: string;
};

/** Tokens of a session's model calls so far. */
export type SessionTokens = {
  cacheRead: number;
  cacheWrite: number;
  input: number;
  output: number;
  total: number;
};

/** A session's cost and tokens, from the thread's running pi session. */
export type SessionUsage = {
  /** How full the model's context window is; absent when pi cannot tell. */
  context?: ContextUsage | null;
  /** Cost of the session's model calls so far, in US dollars. */
  cost: number;
  tokens: SessionTokens;
};

/** `thread.set_model` params. */
export type SetModelParams = {
  modelId: string;
  provider: string;
  threadId: string;
};

/**
 * `settings.set` params: values applied over the declared ones until the daemon restarts or the next
 * `workspaces.reload_init` (DMN-1206); nothing is written. Absent ones are unchanged.
 */
export type SetSettingsParams = {
  /** Daemon-wide values to set (PRT-231); absent fields are unchanged. */
  daemon?: DaemonSettings | null;
  /** Bindings replacing the ones with the same mode and keys (`command: ""` unbinds the default). */
  keymap?: KeymapEntry[] | null;
  /** UI values to set; absent fields are unchanged. */
  ui?: UiSettings | null;
};

/** `thread.set_thinking` params. */
export type SetThinkingParams = {
  level: unknown;
  threadId: string;
};

/** `views.set` params (DMN-364, DMN-977): replaces the workspace's live views manifest; no file is written. */
export type SetViewsParams = {
  /**
   * The manifest this one was made from: set only while the workspace still shows it (its `views/<id>` topic's
   * `manifest`, equal as JSON); else `conflict` (DMN-364). Absent: set whatever it shows.
   */
  expected?: ViewsFile | null;
  /** The whole manifest (AGT-010), shown instead of the declared views until they change or reload. */
  manifest: unknown;
  workspaceId: string;
};

/** `widgets.state_set` params (DMN-086). */
export type SetWidgetStateParams = {
  /** The widget instance: its `instance` prop, else its reference (AGT-010). */
  instance: string;
  key: string;
  /** Any JSON value; `null` deletes the key. */
  value: unknown;
  workspaceId: string;
};

/**
 * The effective daemon-wide settings (DMN-1272, DMN-1206, UI-097): what the user's init file declares (`ctx.settings`,
 * `ctx.keys.bind`), with the runtime changes of `settings.set` over it.
 */
export type Settings = {
  /** What the user's init file declares for every workspace's agents (DMN-1204); absent when it declares none. */
  agents?: AgentsSettings | null;
  /** Daemon-wide values a window may change live (PRT-231); absent when nothing sets them. */
  daemon?: DaemonSettings | null;
  /** Why the user's init file failed to load in the user host (its settings do not apply); `null` otherwise. */
  error: string | null;
  /**
   * Bindings over the defaults: the user's `ctx.keys.bind` in declaration order, then the `settings.set` ones;
   * `command: ""` removes a default binding.
   */
  keymap: KeymapEntry[];
  /** The ways of working the user's init file declares (D-42), in its order; absent when it declares none. */
  modi?: Modus[] | null;
  /**
   * The shell's slots the user's init file fills (`ctx.shell.slot(name, ref)`, e.g. a flavor's `left`), by slot: a
   * widget reference as declared, a module path as `./widgets/shell.<slot>`, the user's widget of that name (the
   * index's `widgets`, PRT-611). Every window shows them, before any workspace and under a workspace's own slots;
   * absent when it fills none.
   */
  shell?: Record<string, string> | null;
  /** How the daemon resumes interrupted turns by itself (DMN-1228, DMN-1229); absent when nothing declares it. */
  threads?: ThreadsSettings | null;
  ui: UiSettings;
  /**
   * The user's init file's default view (a flavor's): a window shows it while a workspace's views have not arrived
   * (UI-100), as the daemon serves it to a workspace whose host is still loading; absent when it declares no view.
   */
  views?: SettingsViews | null;
};

/**
 * A way of working (D-42, `ctx.modi.define`): views and keys a window puts over whatever workspace it shows. Which one
 * a window is in is the window's own; threads, files and data are the same in all of them.
 */
export type Modus = {
  id: string;
  title: string;
  description?: string;
  /** The first is where the modus opens. */
  views: SettingsView[];
  /** Bindings over the workspace's. */
  keymap: KeymapEntry[];
};

/** The views of {@link Settings}. */
export type SettingsViews = {
  /** The view a views manifest's `default` would pick among the user's: id `default`, else the first by id. */
  default: SettingsView;
};

/** A view as a views manifest holds it, with its id. */
export type SettingsView = {
  id: string;
  title: string;
  /** A widget name, `[widget, props]` or `[container, props, ...children]`. */
  layout: unknown;
};

/** The look of the whole UI (UI-794): Crush (default) or the opt-in boring skin. Any palette works with either. */
export type Skin =
  /** omfp's own look (UI-120): monospace chrome, box-drawing glyphs, gradients and motion (default). */
  | "crush"
  /** Calm and neutral (UI-795): system sans-serif, gray chrome, light borders, no decorative motion. */
  | "boring";

/** `jobs.start` params (DMN-080, DMN-215). */
export type StartJobParams = {
  /** Run as `sh -c <command>` in the workspace folder. */
  command: string;
  /**
   * A job of the same workspace the new one takes the place of: killed if it still runs, then forgotten (its
   * topic is `not_found` for new subscribers); an unknown id is ignored.
   */
  replaces?: string | null;
  workspaceId: string;
};

/** `terminals.start` params (TRM-100). */
export type StartTerminalParams = {
  cols: number;
  /** Run as `sh -c <command>` attached to a PTY. */
  command: string;
  /** Workspace-relative directory; omitted means the workspace folder. */
  cwd?: string | null;
  rows: number;
  workspaceId: string;
};

/** `thread.stop` params (PRT-085). */
export type StopThreadParams = {
  /** Also stop every thread of its spawned tree: the threads it spawned, transitively (AGT-070, DMN-162). */
  cascade?: boolean;
  threadId: string;
};

/** `subscribe` params (PRT-020, PRT-222). */
export type SubscribeParams = {
  /** Last event the client has; the daemon replays from there when it still can. */
  since?: Position | null;
  topic: Topic;
  /**
   * Whether the subscription watches its thread (PRT-025): absent or `true` watches it; `false` follows a
   * `thread/<id>` the window only keeps for a quick return (no widget shows it), which neither keeps its host from
   * the idle reaper (DMN-034) nor makes the window the one the user last used on it (DMN-060). Only `thread/<id>`
   * topics take `false` (PRT-222).
   */
  watch?: boolean | null;
};

/** `subscribe` result: catch-up from the ring buffer, or a full state (PRT-020, PRT-021). */
export type SubscribeResult =
  /** Events from `fromSeq` follow as `event` frames. */
  | {
    epoch: string;
    fromSeq: number;
    mode: "replay";
  }
  /**
   * The topic's state at `seq`; live events after `seq` follow. `state` is a `ThreadState` (`@omfp/core`) for
   * `thread/<id>` and an `IndexSnapshot` for `index`.
   */
  | {
    epoch: string;
    mode: "snapshot";
    seq: number;
    state: unknown;
  };

/** Cursor position in an agent-readable terminal screen (TRM-106); row and column are zero-based. */
export type TerminalCursor = {
  column: number;
  row: number;
  visible: boolean;
};

/** `terminals.input` params (TRM-101): raw bytes encoded as base64 for JSON transport. */
export type TerminalInputParams = {
  data: string;
  terminalId: string;
};

/** Params naming one terminal session (TRM-100). */
export type TerminalRef = {
  terminalId: string;
};

/** `terminals.resize` params (TRM-101). */
export type TerminalResizeParams = {
  cols: number;
  rows: number;
  terminalId: string;
};

/** Current visible plain-text screen of a daemon-owned PTY session (TRM-106). */
export type TerminalScreen = {
  alternateScreen: boolean;
  cols: number;
  /** Visible cells as plain text. Trailing blank cells and rows are omitted. */
  contents: string;
  cursor: TerminalCursor;
  /** Increases after output, resize or exit; pass it as `afterRevision` to wait for a change. */
  revision: number;
  rows: number;
  status: TerminalStatus;
};

/** `terminals.screen` params (TRM-106). */
export type TerminalScreenParams = {
  /** Return immediately when the screen has a different revision; otherwise wait for output, resize or exit. */
  afterRevision?: number | null;
  terminalId: string;
  /** Long-poll duration in milliseconds; at most 30 seconds. */
  waitMs?: number | null;
};

/** The user's theme: CSS applied after the built-in tokens (DMN-1273). */
export type Theme = {
  /** `null`: the built-in themes only. */
  css: string | null;
};

/** `threads.archive` and `threads.delete` params (DMN-1075). */
export type ThreadCloseParams = {
  /**
   * Required while runs the thread's agent started, or its children (AGT-424), still run; otherwise `conflict`.
   */
  jobs?: CloseJobs | null;
  threadId: string;
};

/** `threads.list` result (PRT-400). */
export type ThreadList = {
  /** In the order of the `index` topic. */
  threads: ThreadSummary[];
};

/** Params naming one thread. */
export type ThreadRef = {
  threadId: string;
};

/** `threads.tag` params (DMN-2091): single words, stored lowercase and without a leading `#`. */
export type TagThreadParams = {
  add?: readonly string[] | null;
  /** Applied after `add`. */
  remove?: readonly string[] | null;
  threadId: string;
};

/** A thread whose conversation contains the query. */
export type ThreadSearchResult = {
  /** A short excerpt around the first match. */
  snippet: string;
  threadId: string;
};

/** `threads.search` result: most recently updated threads first, at most 200. */
export type ThreadSearchResults = {
  results: ThreadSearchResult[];
};

/**
 * `thread.session` result: what the daemon knows of a thread's pi session; it never starts the thread host. Absent
 * fields are unknown: `sessionId` and `sessionFile` before the session was loaded or written, and `messageCount`,
 * `model`, `thinkingLevel` and `usage` while the thread host does not run (they come from its running session).
 */
export type ThreadSession = {
  /** The thread's approval mode (DMN-952); this daemon leaves it out: the thread summary carries it (PRT-450). */
  approvalMode?: ApprovalMode | null;
  /** The session's working directory: the workspace folder. */
  cwd: string;
  /** Messages of the session's current branch, pi's `system` messages left out; absent while the host does not run. */
  messageCount?: number | null;
  /** `provider/id` of the running session's model; absent while the host does not run or without a model. */
  model?: string | null;
  /** Interactive requests are waiting for an answer. */
  needsAttention: boolean;
  /** The `ProcessState` (`@omfp/core`), as on the thread summary. */
  process: unknown;
  /** The session's folder roots: pi has no per-session roots, so the workspace folder only. */
  roots: string[];
  /** The thread's own pi session directory (`<data>/threads/<id>/sessions`). */
  sessionDir: string;
  /** The session's `.jsonl` file in `sessionDir`; absent while pi has not written it. */
  sessionFile?: string | null;
  /** pi's session id; absent before the session was first loaded. */
  sessionId?: string | null;
  /** Idle with nothing queued or pending (pi's `agent_settled`); `false` while the agent works. */
  settled: boolean;
  /** The running session's thinking level; absent while the host does not run. */
  thinkingLevel?: string | null;
  threadId: string;
  /** What the session used so far, from the thread's running session; absent while the host does not run. */
  usage?: SessionUsage | null;
  workspaceId: string;
};

/** Live queue depth and pacing of a thread whose queue is non-empty (DMN-2094, PRT-746). */
export type ThreadQueueSummary = {
  /** Queued steering messages waiting to run. */
  steering: number;
  /** Queued follow-up messages waiting to run. */
  followUp: number;
  /** Messages enqueued in the rolling 5-minute pacing window. */
  enqueued: number;
  /** Queued messages dequeued for processing in the rolling 5-minute pacing window. */
  processed: number;
  /** Unix ms when the oldest currently waiting message entered the queue. */
  oldestAt: number;
  /** Unix ms when the rolling pacing window started (earliest recorded event in the window, else `oldestAt`). */
  since: number;
  /** True while messages arrive faster than the thread drains them, or a backlog of 3+ waits with zero drains. */
  lagging: boolean;
};

/** What the thread list shows about a thread. */
export type ThreadSummary = {
  /** An independent native profile, fixed when the thread was created (PRT-639). Absent on Pi. */
  harness?: HarnessIdentity;
  /** A scheduler owns the thread's turns, including follow-ups (AGT-535). */
  swarmId?: string;
  /** Optional agent operations this thread offers. Absent for legacy peers (PRT-638). */
  agentMethods?: readonly string[];
  /**
   * The background jobs the thread's agent started that run, then the newest of those that ended, at most 3, in the
   * order they started (PRT-354); absent when there is none.
   */
  agentJobs?: AgentJob[];
  /**
   * The thread's approval mode (DMN-952, PRT-450): set by `threads.create` / `threads.update`, inherited by a fork;
   * absent for `yolo`, the default.
   */
  approvalMode?: ApprovalMode | null;
  archivedAt?: number | null;
  createdAt: number;
  /** A disposable thread (`threads.create { ephemeral: true }`, DMN-1400); absent for any other. */
  ephemeral?: boolean;
  /**
   * How many parents up to a thread without one (AGT-420): 1 for a child, 2 for a child's child; absent for a thread
   * without a parent (depth 0).
   */
  depth?: number;
  /** The thread this one was forked from (`threads.fork`, DMN-1072); absent for a thread that is no fork. */
  forkedFrom?: ForkOrigin | null;
  id: string;
  /**
   * When the daemon stopped (unix ms) while the thread's agent was mid-turn or waiting on async work: its last turn
   * was interrupted by a daemon restart and nothing continued it since (PRT-229, DMN-1071). `thread.resume`
   * continues it; any message to the thread clears it. Absent otherwise.
   */
  interruptedAt?: number | null;
  /** Interactive requests are waiting for an answer. */
  needsAttention: boolean;
  /**
   * Its place among the threads of its workspace (archived ones included) in the left column, from 0; the same in
   * every window (DMN-282).
   */
  position: number;
  /**
   * The thread whose agent started this one as its child (a subagent, `task`, or `threads.create` with
   * `parentThreadId`, AGT-420); absent for a thread without a parent.
   */
  parentThreadId?: string;
  /** Whether the thread's host runs, starts, stopped or failed. */
  process: ProcessState;
  provenance: Provenance;
  /** Live queue depth and pacing while at least one message waits (DMN-2094, PRT-746); absent when empty. */
  queue?: ThreadQueueSummary;
  /** A child that windows may show but not send anything (AGT-421); absent when they may. */
  readOnly?: boolean;
  /** Idle with nothing queued or pending (pi's `agent_settled`). */
  settled: boolean;
  /** The user's tags (`threads.tag`, PRT-745): lowercase, without `#`, in alphabetical order; absent without any. */
  tags?: readonly string[];
  /** `""` until the first message (DMN-1070). */
  title: string;
  titleSource: TitleSource;
  /** The thread's only tools (`threads.create`'s `tools`, AGT-500, PRT-490); absent for a thread with every tool. */
  tools?: readonly string[];
  updatedAt: number;
  /** The workspace the thread lives in: its session's working directory is the workspace folder. */
  workspaceId: string;
};

/** The workspace of a new thread. */
export type ThreadWorkspace =
  /** An existing workspace. */
  | {
    id: string;
  }
  /**
   * A new workspace, as `workspaces.create` makes it; its name defaults to the thread's title, else to the first
   * words of its first message.
   */
  | {
    new: CreateWorkspaceParams;
  };

/** `thread.stop` result (PRT-085). */
export type ThreadsStopped = {
  /**
   * The threads whose host is now stopped: the thread first, then the rest of its spawned tree in the
   * order they were stopped.
   */
  threadIds: string[];
};

/**
 * Daemon-wide thread settings, declared in the user's init file; an absent value is the default.
 */
export type ThreadsSettings = {
  /** Whether the daemon resumes interrupted turns itself, as `thread.resume` does (default `false`). */
  autoResume?: boolean | null;
  /** How many times a thread whose host keeps crashing is resumed within the window (default 3). */
  autoResumeCrashLimit?: number | null;
  /** The window of `autoResumeCrashLimit`, in minutes (default 10). */
  autoResumeCrashWindowMinutes?: number | null;
  /** Number of unbound thread workers to keep ready (default 0, DMN-1447). */
  prewarm?: 0 | 1 | null;
};

/** Where a thread's title comes from (DMN-1070). */
export type TitleSource =
  /** The first words of the first message (or `""` before it), until a title is generated or set. */
  | "placeholder"
  /** Generated from the conversation by the daemon. */
  | "generated"
  /** Set by the user or an agent (`threads.create`, `threads.update`, `agents.set_title`); never replaced. */
  | "set";

/** `index`, `thread/<id>`, `views/<id>`, `job/<id>`, `jobs/<id>` or `terminal/<id>`. */
export type Topic = string;

/** Params naming one topic (`unsubscribe`). */
export type TopicParams = {
  topic: Topic;
};

/** The `event` of a transient frame (PRT-054). */
export type TransientEvent =
  /**
   * A plugin's signal on `thread/<id>` (`ctx.threads.signal(threadId, name, data)`, PRT-054): `data` is the
   * plugin's, plain JSON; windows following the thread hear it, nobody else, and nothing keeps it.
   */
  | {
    data: unknown;
    kind: "signal";
    name: string;
  };

/** The UI's settings; an absent value is the default (UI-097). */
export type UiSettings = {
  density?: Density | null;
  desktop?: DesktopSettings | null;
  /** Root font size in px (10..=28, default 17); every rem-based size token scales with it. */
  fontSize?: number | null;
  fonts?: FontSettings | null;
  motion?: Motion | null;
  notifications?: NotificationMode | null;
  /**
   * How many hidden threads each window keeps followed for a quick return (UI-996): a number (0..=100, default 20)
   * or `"all"`. Their states stay in the window's memory, but their thread hosts are not kept alive (PRT-222).
   */
  recentThreads?: RecentThreads | null;
  /** Show informational xdev notices in the transcript (UI-043); absent or false hides them, without dropping events. */
  showXdevNotices?: boolean | null;
  /** The skin (UI-794): `crush` (absent, the default) or the opt-in `boring`; independent of `theme`. */
  skin?: Skin | null;
  /**
   * The colour theme (UI-510); absent is Synth, omfp's own. The windows apply the user theme (`/theme.css`) only
   * with `matugen`.
   */
  theme?: BuiltinTheme | null;
};

/** `views.unmount` params (DMN-1275). */
export type UnmountParams = {
  id: string;
  workspaceId: string;
};

/** `views.unmount` result (DMN-1275). */
export type Unmounted = {
  /** Whether it removed the floating panel `id`. */
  panel: boolean;
  /** The views it removed because they were left empty, in id order. */
  removedViews: string[];
  /** The views it removed nodes from (and kept), in id order. */
  views: string[];
};

/** `threads.update` params; absent fields are unchanged. */
export type UpdateThreadParams = {
  /** The thread's approval mode, applied from its next tool call (DMN-952); an agent may not set it (DMN-956). */
  approvalMode?: ApprovalMode | null;
  threadId: string;
  title?: string | null;
};

/** `workspaces.update` params. */
export type UpdateWorkspaceParams = {
  /** New unique name; the folder is not moved. */
  name: string;
  workspaceId: string;
};

/**
 * How pressing a notification is: `normal` reaches the phones only while no omfp window has the focus, `high`
 * always (PRT-240).
 */
export type Urgency = "normal" | "high";

/**
 * `user.call` params (PRT-456): calls `method`, a method the user's init file defines in the user host
 * (`ctx.methods.define`, daemon-wide), with `params`; the result is the method's. Windows only.
 */
export type UserCallParams = {
  method: string;
  params?: unknown;
};

/**
 * `views.errors` result (PRT-116): the latest init file errors of every window whose
 * report is about the workspace, by connection.
 */
export type ViewErrors = {
  /** One entry per window showing the workspace, those without errors included. */
  windows: WindowFileErrors[];
};

/** Where a view of a window comes from (PRT-122). */
export type ViewSource =
  /** The window's built-in default view: the workspace's views manifest has not arrived yet or is invalid. */
  | "builtin"
  /**
   * The workspace's views manifest (its `views/<id>` topic): the views its init files and evals declare
   * (`ctx.views.define`), the user's init file's when the workspace declares none, the default manifest when nothing
   * declares any, or the live manifest replacing them (`views.set`, mounts); also when a window module changed its
   * layout (UI-1160).
   */
  | "manifest"
  /** Added in this window by a window module the user's init file loads (`ctx.window.load`, `views.use`). */
  | "user_init"
  /** Added in this window by a window module the workspace's init files load (`ctx.window.load`, `views.use`). */
  | "workspace_init";

/** Change on a `views/<workspaceId>` topic, whose state is a `ViewsState` (PRT-040). */
export type ViewsEvent =
  /** The manifest changed: replaces `manifest` and `declared` (PRT-510). */
  | {
    /** The declared manifest while live changes replace it; `null` or absent without live changes. */
    declared?: unknown;
    kind: "views_manifest";
    manifest?: unknown;
  }
  /** The methods the workspace declares changed (`ctx.methods.define`): replaces `methods`. */
  | {
    kind: "views_methods";
    methods: string[];
  }
  /** A declared or live widget appeared, changed or went away: replaces `widgets`. */
  | {
    kind: "views_widgets";
    widgets: WidgetInfo[];
  }
  /**
   * The key bindings the workspace's init files and evals declare (`ctx.keys.bind`) changed: replaces `keymap`.
   */
  | {
    keymap: WorkspaceBinding[];
    kind: "views_keymap";
    /** PRT-655. Older daemons omit this field. */
    palette?: PaletteData;
    overlay?: Changes.OverlaySnapshot;
  }
  /** The workspace's window modules (`ctx.window.load`) or their files changed: replaces `init`. */
  | {
    init?: string | null;
    kind: "views_init";
  }
  /** A widget stored a value (`null`: removed the key, DMN-086). */
  | {
    instance: string;
    key: string;
    kind: "widget_stored";
    value: unknown;
  };

/** The views manifest a workspace shows, as `views.set`'s `expected` names it (DMN-364). */
export type ViewsFile = null | unknown;

/** State of a `views/<workspaceId>` topic (PRT-040, DMN-970). */
export type ViewsState = {
  /** Workspace command presets and shortcuts (PRT-655). Absent until the first edit. */
  palette?: PaletteData;
  overlay?: Changes.OverlaySnapshot;
  /**
   * What the workspace's init files declare (PRT-510), while live changes (`views.set`, `views.mount`, …) make
   * `manifest` something else; `null` or absent when `manifest` is what they declare. A window tells the nodes the
   * code declares from live ones, and the views with live changes, by it.
   */
  declared?: unknown;
  /**
   * The version of the workspace's window modules (`ctx.window.load`, served under the widget base with their
   * files); `null` when its init files load none and none failed.
   */
  init?: string | null;
  /** The key bindings the workspace's init files and evals declare (`ctx.keys.bind`), in declaration order. */
  keymap?: WorkspaceBinding[];
  /**
   * The views manifest the workspace shows (AGT-010): the live one (`views.set`, mounts), else the one its
   * declarations make (the default manifest without any declared view, DMN-971).
   */
  manifest?: unknown;
  /**
   * The methods the workspace's init files and evals declare (`ctx.methods.define`), sorted: what `workspace.call`
   * reaches; empty while its host is down.
   */
  methods?: string[];
  /** What widgets stored with `useStored` (DMN-086): instance → key → value. */
  stored: Record<string, Record<string, unknown>>;
  /** The widgets the workspace declares (`ctx.widgets.define`) and the live ones (`widgets.copy`, mounts), by name. */
  widgets: WidgetInfo[];
};

/** `subscribe.pending` params (PRT-631): a `subscribe` request of this connection, by its `id`. */
export type SubscribePendingParams = {
  request: string;
};

/** `subscribe.pending` result (PRT-631). */
export type SubscribePending = {
  /** Whether the daemon is still preparing that request: `false` once it wrote its answer, or for an unknown id. */
  pending: boolean;
};

/** `watch` params: whether the live subscription of `topic` watches its thread (PRT-223). */
export type WatchParams = {
  topic: Topic;
  /** `true`: watched, as a shown thread; `false`: kept only for a quick return (PRT-222). */
  watch: boolean;
};

/** `windows.check_widget` result (PRT-124). */
export type WidgetChecked = {
  /** The out-of-sight instance as the window saw it when it rendered, failed or ran out of time. */
  report: WidgetReport;
  /** `false` when the window ran out of time before the widget rendered or failed (`report.state` is `loading`). */
  settled: boolean;
  windowId: number;
};

/** `widgets.copy` result: the new widget is `./widgets/<name>`. */
export type WidgetCopied = {
  name: string;
};

/** A widget folder the daemon serves (DMN-970). */
export type WidgetInfo = {
  /** The entry file (`index.tsx`, `index.ts`, `index.jsx` or `index.js`, the first present); `null` without one. */
  entry?: string | null;
  /** The folder's name. */
  name: string;
  source: WidgetSource;
  /** Hash of the relative path, size and modification time of every file in the folder: changes with every save. */
  version: string;
};

/** A `useJob` job of a widget instance (AGT-019). */
export type WidgetJobReport = {
  command: string;
  exitCode?: number | null;
  /** How many jobs the instance started for the command. */
  runs: number;
  signal?: number | null;
  startedAt?: number | null;
  /** `pending`, `running`, `succeeded` or `failed`. */
  status: string;
  /** The last output lines (stdout and stderr), oldest first. */
  tail: string[];
};

/** One widget instance as a window shows it (PRT-043). */
export type WidgetReport = {
  /** Console errors and uncaught errors whose stack names the widget's module, oldest first. */
  console: string[];
  /** The compile stand-in's, import's and error boundary's errors (`file:line:column: message` when known). */
  errors: string[];
  /** The node's `instance` prop when it is a string, else its reference. */
  instance: string;
  /** Its `useJob` jobs (AGT-019). */
  jobs: WidgetJobReport[];
  /** The widget folder's name. */
  name: string;
  /** The view node's reference (`./widgets/tests`, or `omfp:<name>` overridden by the workspace). */
  reference: string;
  source: WidgetSource;
  state: WidgetReportState;
  /** The text the widget renders. */
  text: string;
  /** The folder version the window imported; `null` while nothing is imported. */
  version?: string | null;
};

/** Where a widget instance stands in a window (PRT-043). */
export type WidgetReportState = "loading" | "rendered" | "compile_error" | "load_error" | "render_error";

/**
 * Where a widget comes from: `workspace` a workspace's declarations (its `views/<id>` topic, served under its id),
 * `user` the user host's (the `index` topic's `widgets`, served under the `user` scope, DMN-1290).
 */
export type WidgetSource = "workspace" | "user";

/** A window's answer to a [`WindowRequest`] (PRT-124). */
export type WindowAnswer =
  /** The command ran; `command` is the id the name resolved to. */
  | {
    command: string;
    kind: "ran";
  }
  /** The command did not run, or failed. */
  | {
    kind: "not_run";
    message: string;
    reason: RunFailure;
  }
  /** The out-of-sight render of a `check_widget`. */
  | {
    kind: "checked";
    report: WidgetReport;
    settled: boolean;
  }
  /** The text a `login_input` asked for; `null` cancels the login. */
  | {
    kind: "login_input";
    value?: string | null;
  };

/** A key binding of a command (PRT-122). */
export type WindowBinding = {
  args?: string[];
  /** Tokens separated by spaces, e.g. `g h`. */
  keys: string;
  mode: KeymapMode;
};

/** A command registered beyond the built-ins (PRT-122). */
export type WindowCommand = {
  aliases?: string[];
  /** The keys bound to it, in every mode. */
  bindings?: WindowBinding[];
  /** Whether it runs now (a command may disable itself). */
  enabled: boolean;
  id: string;
  source: CommandSource;
  title: string;
  /** The widget reference that registered it; `null` for an init file's. */
  widget?: string | null;
};

/** The init file errors one window reports (PRT-116). */
export type WindowFileErrors = {
  /** The `client` of the window's `system.hello`. */
  client: string;
  errors: FileErrorReport[];
};

/** `windows.list` result (PRT-123). */
export type WindowList = {
  /** The windows that reported, the most recently focused first. */
  windows: WindowSummary[];
};

/** Params naming one window (PRT-123). */
export type WindowRef = {
  windowId: number;
};

/** The window's context, when reported (PRT-632). */
export type WindowContext = "thread" | "draft" | "workspace";

/** What a window shows besides its widgets (PRT-122): sent as `widgets.report`'s `window`. */
export type WindowReport = {
  /** PRT-655. A bounded catalog for agents editing this workspace's palette. */
  palette?: readonly PaletteCommand[];
  /** The view the window shows; `null` without a workspace. */
  activeView?: string | null;
  /** The commands registered beyond the built-ins: by an init file or a workspace or user widget. */
  commands?: WindowCommand[];
  context?: WindowContext;
  /** The view shown when none is chosen. */
  defaultView?: string | null;
  /** Its native desktop window (PRT-460); `null` or absent in a browser. */
  desktop?: DesktopWindow | null;
  /** Whether the window has the focus. */
  focused?: boolean;
  /** The modus it is in (D-42); `null` or absent for none. */
  modus?: string | null;
  /** The thread the window shows; `null` for none. */
  threadId?: string | null;
  /**
   * The views of the window's switcher, after the views manifest, the window modules and their transforms, in its
   * order.
   */
  views?: WindowView[];
};

/** What the daemon asks a window (PRT-124): sent as `{ type: "window_request", id, request }`. */
export type WindowRequest =
  /** Runs a registered command by id or alias, in the global scope. */
  | {
    args: string[];
    command: string;
    kind: "run_command";
  }
  /** Mounts the widget out of sight, waits until it rendered or failed (at most `timeoutMs`), then unmounts it. */
  | {
    kind: "check_widget";
    reference: string;
    timeoutMs: number;
    /** The folder version to wait for; `null` takes whatever the window has. */
    version?: string | null;
  }
  /**
   * The login of `providerId` asks to open `url` (PRT-131); `launchUrl`, a short loopback redirect to it on the
   * daemon's host, is the safer copy. A notice: the window does not answer it.
   */
  | {
    instructions?: string | null;
    kind: "login_url";
    launchUrl?: string | null;
    name: string;
    providerId: string;
    url: string;
  }
  /** Progress of the login of `providerId` (PRT-131). A notice: the window does not answer it. */
  | {
    kind: "login_progress";
    message: string;
    name: string;
    providerId: string;
  }
  /**
   * The login of `providerId` asks for text, e.g. the code or redirect URL the provider's page shows (PRT-131);
   * answered with `login_input`.
   */
  | {
    kind: "login_input";
    message: string;
    name: string;
    placeholder?: string | null;
    providerId: string;
    /** The text is a secret, an API key (PRT-634): the window masks it. */
    secret?: true;
  }
  /** Close the matching login input without answering it (PRT-627). */
  | {
    kind: "login_input_closed";
    requestId: string;
  }
  /**
   * A notification for the user (`agents.notify`, DMN-375; `notify.send`, PRT-240), sent to the user's focused window,
   * else the most recently focused one: the window shows `title` and `body` as a notice, about the thread `threadId`
   * if any (UI-936); pressing it goes to `url` if any. A notice: the window does not answer it.
   */
  | {
    body: string;
    kind: "notify";
    tag?: string | null;
    threadId?: string | null;
    title: string;
    url?: string | null;
  };

/** `windows.state` result (PRT-123): all a window reports. */
export type WindowState = {
  activeView?: string | null;
  client: string;
  commands: WindowCommand[];
  context?: WindowContext;
  defaultView?: string | null;
  /** Its native desktop window (PRT-460); `null` in a browser. */
  desktop: DesktopWindow | null;
  /** The errors it shows of init files (UI-304). */
  fileErrors: FileErrorReport[];
  focused: boolean;
  /** The modus it is in (D-42); `null` for none. */
  modus: string | null;
  threadId?: string | null;
  views: WindowView[];
  /** The workspace and user widgets of its current view (PRT-043). */
  widgets: WidgetReport[];
  windowId: number;
  workspaceId?: string | null;
};

/** One window of `windows.list` (PRT-123). */
export type WindowSummary = {
  activeView?: string | null;
  /** The `client` of its `system.hello`. */
  client: string;
  context?: WindowContext;
  /** Its native desktop window (PRT-460): find it among the window manager's by `pid` and `title`; `null` in a browser. */
  desktop: DesktopWindow | null;
  /** How many errors it shows: init files (`fileErrors`) and widgets in an error state. */
  errors: number;
  focused: boolean;
  /** The modus it is in (D-42), changed with `windows.run { command: "modus.<id>" }`; `null` for none. */
  modus: string | null;
  threadId?: string | null;
  /** The window's connection number (`system.hello`'s `connection`). */
  windowId: number;
  /** The workspace it shows; `null` for none. */
  workspaceId?: string | null;
};

/** One view of a window (PRT-122). */
export type WindowView = {
  /** The titles of the tabs the init files declare that this window closed in it (UI-1130, PRT-511). */
  hiddenTabs?: string[];
  id: string;
  /** `true` while live changes make it differ from what the init files declare (UI-1133, PRT-511). */
  live?: boolean;
  source: ViewSource;
  title: string;
  /** The widget references of its layout. */
  widgets: string[];
};

/** A folder threads work in (D-11). */
export type Workspace = {
  createdAt: number;
  /** The visible top-level directories of the folder, symlinks to directories included, by name (D-11, DMN-022). */
  folders: WorkspaceFolder[];
  id: string;
  /** Its declared jobs at a glance; absent without jobs and without a refused file (PRT-210). */
  jobs?: JobCounts | null;
  /** Unique among workspaces. */
  name: string;
  /** Absolute path of the folder (under the daemon's workspaces root), unique among workspaces. */
  path: string;
  /** Its place among the workspaces in the left column, from 0; the same in every window (DMN-281). */
  position: number;
  provenance: Provenance;
  /** Threads living in the workspace, archived ones included, oldest first (DMN-027). */
  threadIds: string[];
};

/** One key binding a workspace's init files or evals declare (`ctx.keys.bind`, `ctx.keys.bindIn`). */
export type WorkspaceBinding = {
  /** Arguments passed to the command. */
  args?: string[];
  /** Command id, built-in or registered by a widget (`useCommand`); `""` removes the binding of `keys`. */
  command: string;
  /** Key sequence, e.g. `g g`, `Ctrl-d`, `Space t`. */
  keys: string;
  /** `normal` for `ctx.keys.bind`; `ctx.keys.bindIn` names it. */
  mode: KeymapMode;
};

/** A top-level directory of a workspace folder (DMN-022). */
export type WorkspaceFolder = {
  /** Entry name in the workspace folder. */
  name: string;
  /** Absolute path inside the workspace (the symlink path for a link, never its target). */
  path: string;
  /** For a symlink: its target, as written in the link. */
  target?: string | null;
};

/** `workspaces.list` result. */
export type WorkspaceList = {
  /** In the order of the `index` topic. */
  workspaces: Workspace[];
};

/**
 * `workspace.call` params (PRT-331): calls `method`, a method the workspace's init files or evals define
 * (`ctx.methods.define`), with `params`; the result is the method's.
 */
export type WorkspaceCallParams = {
  method: string;
  params?: unknown;
  workspaceId: string;
};

/** Params naming one workspace. */
export type WorkspaceRef = {
  workspaceId: string;
};

/** `workspaces.check` result (AGT-342): the report of the workspace's init files and widgets, as Markdown. */
export type WorkspaceChecked = {
  text: string;
};

/** `workspaces.write_file` params (DMN-090). */
export type WriteFileParams = {
  /** The new text of the file (UTF-8). */
  content: string;
  /**
   * The `hash` of the file the text was based on: a file that no longer has it is `conflict`. Absent: the file
   * must not exist yet.
   */
  expectedHash?: string | null;
  /** As in `workspaces.read_file`. */
  path: string;
  workspaceId: string;
};

/** Params and result type of every method (PRT-010). */
export interface Methods {
  "releases.list": { params: Empty; result: ReleasesState };
  "releases.apply": { params: { id: string }; result: ReleasesState };
  "releases.undo": { params: Empty; result: ReleasesState };
  "releases.restart": { params: Empty; result: Empty };
  "releases.follow": { params: Empty; result: ReleasesState };
  "system.hello": { params: HelloParams; result: HelloResult };
  "subscribe": { params: SubscribeParams; result: SubscribeResult };
  "unsubscribe": { params: TopicParams; result: Empty };
  "watch": { params: WatchParams; result: Empty };
  "subscribe.pending": { params: SubscribePendingParams; result: SubscribePending };
  "fs.complete": { params: CompletePathParams; result: PathCompletions };
  "workspaces.create": { params: CreateWorkspaceParams; result: Workspace };
  "workspaces.update": { params: UpdateWorkspaceParams; result: Workspace };
  "workspaces.remove": { params: RemoveWorkspaceParams; result: Empty };
  "workspaces.rescan": { params: WorkspaceRef; result: Workspace };
  "workspaces.read_file": { params: ReadFileParams; result: FileContent };
  "workspaces.find_file": { params: FindFileParams; result: FileCandidates };
  "workspaces.write_file": { params: WriteFileParams; result: FileWritten };
  "workspaces.reorder": { params: ReorderWorkspaceParams; result: Empty };
  "harnesses.list": { params: { workspaceId: string }; result: HarnessCatalog };
  "harnesses.create": {
    params: Pick<CreateThreadParams, "title" | "prompt" | "images" | "thinkingLevel"> & {
      workspaceId: string;
      offer: string;
      access: HarnessIdentity["access"];
      /** The `id` of a model of the account's `harnesses.models` (PRT-732). */
      model?: string;
      /** Recheck the exact default model and, for automatic choices, its allowance before creation (PRT-748). */
      selection?: DefaultSelection;
    };
    result: ThreadSummary;
  };
  "harnesses.models": { params: { workspaceId: string; offer: string }; result: AvailableModels };
  "harnesses.handoff": { params: Handoff; result: ThreadSummary };
  "handoffs.list": { params: ReturnType<typeof Chats.ChatSource>; result: ReturnType<typeof Chats.HandoffIndex> };
  "handoffs.send": { params: ReturnType<typeof Chats.SendDraft>; result: ReturnType<typeof Chats.HandoffRef> };
  "handoffs.inbox": { params: Empty; result: ReturnType<typeof Chats.HandoffInbox> };
  "handoffs.open": { params: ReturnType<typeof Chats.HandoffRef>; result: ReturnType<typeof Chats.OpenHandoff> };
  "handoffs.dismiss": { params: ReturnType<typeof Chats.DismissDraft>; result: ReturnType<typeof Chats.HandoffRef> };
  "handoffs.start": { params: ReturnType<typeof Chats.StartDraft>; result: ThreadSummary };
  "swarms.start": { params: SwarmPlan; result: SwarmView };
  "swarms.list": { params: { workspaceId: string; before?: string }; result: { runs: readonly SwarmSummary[] } };
  "swarms.get": { params: { runId: string }; result: SwarmView };
  "swarms.control": { params: SwarmControl; result: SwarmView };
  "swarms.offers": { params: { workspaceId: string }; result: HarnessCatalog };
  "swarms.targets": { params: { workspaceId: string }; result: readonly SwarmTarget[] };
  "threads.create": { params: CreateThreadParams; result: ThreadSummary };
  "threads.update": { params: UpdateThreadParams; result: ThreadSummary };
  "threads.reorder": { params: ReorderThreadParams; result: Empty };
  "threads.archive": { params: ThreadCloseParams; result: Empty };
  "threads.unarchive": { params: ThreadRef; result: Empty };
  "threads.tag": { params: TagThreadParams; result: ThreadSummary };
  "threads.delete": { params: ThreadCloseParams; result: Empty };
  "threads.fork": { params: ForkParams; result: ThreadSummary };
  "threads.search": { params: SearchThreadsParams; result: ThreadSearchResults };
  "thread.prompt": { params: PromptParams; result: PromptResult };
  "thread.steer": { params: SteerParams; result: Empty };
  "thread.follow_up": { params: MessageParams; result: Empty };
  "thread.abort": { params: ThreadRef; result: unknown };
  "thread.queue.remove": { params: QueueMessageParams; result: unknown };
  "thread.queue.promote": { params: QueueMessageParams; result: unknown };
  "thread.set_model": { params: SetModelParams; result: Empty };
  "thread.set_thinking": { params: SetThinkingParams; result: Empty };
  "thread.models": { params: ThreadRef; result: AvailableModels };
  "thread.thinking_levels": { params: ThreadRef; result: unknown };
  "thread.commands": { params: ThreadRef; result: unknown };
  "thread.compact": { params: CompactParams; result: unknown };
  "thread.tree": { params: ThreadRef; result: unknown };
  "thread.navigate": { params: NavigateParams; result: unknown };
  "thread.label": { params: LabelParams; result: Empty };
  "thread.bash": { params: BashParams; result: unknown };
  "thread.state": { params: ThreadRef; result: unknown };
  "thread.session": { params: ThreadRef; result: ThreadSession };
  "thread.restart": { params: ThreadRef; result: Empty };
  "thread.resume": { params: ThreadRef; result: PromptResult };
  "thread.stop": { params: StopThreadParams; result: ThreadsStopped };
  "interaction.respond": { params: RespondParams; result: Empty };
  "card.answer": { params: CardAnswerParams; result: Empty };
  "theme.get": { params: Empty; result: Theme };
  "theme.set": { params: Theme; result: Empty };
  "settings.get": { params: Empty; result: Settings };
  "settings.set": { params: SetSettingsParams; result: Settings };
  "palette.list": { params: PaletteListParams; result: PaletteList };
  "palette.edit": { params: PaletteEditParams; result: PaletteData };
  "overlay.inspect": { params: Changes.OverlayQuery; result: Changes.OverlayInspection };
  "overlay.preview": { params: Changes.OverlayProposal; result: Changes.OverlayPreview };
  "overlay.edit": { params: Changes.OverlayProposal; result: Changes.OverlayInspection };
  "views.set": { params: SetViewsParams; result: Empty };
  "views.reset": { params: WorkspaceRef; result: Empty };
  "widgets.copy": { params: CopyWidgetParams; result: WidgetCopied };
  "widgets.state_set": { params: SetWidgetStateParams; result: Empty };
  "widgets.report": { params: ReportWidgetsParams; result: Empty };
  "widgets.compile": { params: CompileWidgetParams; result: CompiledWidget };
  "jobs.start": { params: StartJobParams; result: JobInfo };
  "jobs.kill": { params: JobRef; result: Empty };
  "jobs.output": { params: JobOutputParams; result: JobOutput };
  "terminals.start": { params: StartTerminalParams; result: TerminalInfo };
  "terminals.screen": { params: TerminalScreenParams; result: TerminalScreen };
  "terminals.input": { params: TerminalInputParams; result: Empty };
  "terminals.resize": { params: TerminalResizeParams; result: Empty };
  "terminals.kill": { params: TerminalRef; result: Empty };
  "jobs.list": { params: WorkspaceRef; result: JobsState };
  "jobs.runs": { params: JobRunsParams; result: JobRuns };
  "jobs.run": { params: JobNameParams; result: RunInfo };
  "jobs.enable": { params: EnableJobParams; result: JobView };
  "views.errors": { params: WorkspaceRef; result: ViewErrors };
  "windows.list": { params: ListWindowsParams; result: WindowList };
  "windows.state": { params: WindowRef; result: WindowState };
  "windows.run": { params: RunInWindowParams; result: RanInWindow };
  "windows.check_widget": { params: CheckWidgetParams; result: WidgetChecked };
  "windows.answer": { params: AnswerWindowParams; result: Empty };
  "notify.send": { params: NotifySendParams; result: NotifySent };
  "agents.notify": { params: AgentNotifyParams; result: NotifySent };
  "agents.open_file": { params: AgentOpenFileParams; result: AgentOpenedFile };
  "agents.set_title": { params: AgentSetTitleParams; result: Empty };
  "push.key": { params: Empty; result: PushKey };
  "push.subscribe": { params: PushSubscribeParams; result: Empty };
  "push.unsubscribe": { params: PushUnsubscribeParams; result: Empty };
  "push.devices": { params: Empty; result: PushDevices };
  "views.mount": { params: MountParams; result: Mounted };
  "views.mount_update": { params: MountUpdateParams; result: Mounted };
  "views.unmount": { params: UnmountParams; result: Unmounted };
  "prompts.history": { params: PromptHistoryParams; result: PromptHistory };
  "threads.list": { params: ListThreadsParams; result: ThreadList };
  "workspaces.list": { params: Empty; result: WorkspaceList };
  "workspaces.mcp_servers": { params: WorkspaceRef; result: McpServers };
  "workspace.call": { params: WorkspaceCallParams; result: unknown };
  "user.call": { params: UserCallParams; result: unknown };
  "workspaces.reload_init": { params: ReloadInitParams; result: ReloadedInit };
  "workspaces.check": { params: WorkspaceRef; result: WorkspaceChecked };
  "thread.mcp_servers": { params: ThreadRef; result: McpServers };
  "thread.mcp_reconnect": { params: McpReconnectParams; result: McpServers };
  "mcp.test": { params: McpTestParams; result: McpServers };
  "mcp.tools": { params: McpToolsParams; result: McpTools };
  "mcp.call": { params: McpCallParams; result: McpCallResult };
  "auth.status": { params: AuthStatusParams; result: AuthStatus };
  "auth.models": { params: Empty; result: AvailableModels };
  "auth.providers": { params: Empty; result: AuthProviders };
  "auth.login": { params: ProviderRef; result: LoggedIn };
  "auth.login_cancel": { params: Empty; result: LoginCancelled };
  "auth.logout": { params: ProviderRef; result: LoggedOut };
}

export type MethodName = keyof Methods;
export type ParamsOf<M extends MethodName> = Methods[M]["params"];
export type ResultOf<M extends MethodName> = Methods[M]["result"];
