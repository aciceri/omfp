/** Texts of the frame and shell widgets, including first-message receipts and choices (UI-1969, UI-1973, UI-1976, UI-1977). */

import type { HarnessIdentity } from "@omfp/protocol";

const harnessNames = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" } satisfies Record<
  HarnessIdentity["kind"],
  string
>;

/** A profile names a sign-in source, not a result of checking that sign-in (UI-1763). */
const profileSignIn = Object.freeze({
  claude: "Claude Agent SDK · Claude Code CLI sign-in",
  codex: "Codex app-server · Codex CLI sign-in",
  antigravity: "agy acp · Antigravity CLI sign-in",
} satisfies Record<HarnessIdentity["kind"], string>);

/** A profile named for its harness needs that name only once (UI-1768). */
const profileTitle = (p: HarnessIdentity) => {
  const harness = harnessNames[p.kind];
  return p.id === harness ? harness : `${p.id} · ${harness}`;
};
const modeName = (access: HarnessIdentity["access"]) => (access === "full" ? "Full YOLO" : "Supervised");
const profileAccess = (p: HarnessIdentity) => modeName(p.access);
const profileIdentity = (p: HarnessIdentity) => [profileTitle(p), p.account, p.node].join(" · ");
const profileScope = (p: HarnessIdentity) =>
  [
    p.tools === "omfp" ? "OMFP tools" : "Native tools only",
    p.checksLogin ? "Login check required" : "Login unchecked",
  ].join(" · ");
/** What a command of a scope says where it does not run (UI-352, UI-407). */
const scopedCommand = (name: string, scope: string) => `${name} runs only with the focus in the ${scope} scope`;

/** The rows a thread's toggle hides and shows (UI-1064, UI-1073): `2 subagents and 1 background command`. */
const nestedRows = (subagents: number, commands: number) =>
  [
    subagents === 0 ? "" : subagents === 1 ? "subagent" : `${subagents} subagents`,
    commands === 0 ? "" : commands === 1 ? "background command" : `${commands} background commands`,
  ]
    .filter((part) => part !== "")
    .join(" and ");

export const shell = {
  untitled: "New thread",
  /** A widget whose methods the daemon does not offer (`HelloResult.methods`). */
  unavailable: {
    title: "Not available",
    hint: (what: string) => `${what}: this daemon does not offer it.`,
  },
  status: {
    awaiting: "awaiting input",
    failed: "failed",
    running: "running",
    starting: "starting",
    idle: "idle",
    stopped: "stopped",
  },
  threads: {
    label: "Threads",
    filter: "Filter threads",
    unread: "unread",
    empty: "No thread",
    noMatch: "No thread matches",
    addThread: "+ thread",
    addThreadIn: (name: string) => `New thread in ${name}`,
    draft: "draft",
    archived: (count: number) => `Archived (${count})`,
    /** A workspace's declared jobs behind their toggle (UI-740). */
    jobs: (count: number) => `Jobs (${count})`,
    unarchive: "Unarchive",
    unarchiveThread: (title: string) => `Unarchive \u201c${title}\u201d`,
    archiveThread: (title: string) => `Archive \u201c${title}\u201d`,
    deleteThread: (title: string) => `Delete \u201c${title}\u201d`,
    collapse: (name: string) => `Collapse ${name}`,
    expand: (name: string) => `Expand ${name}`,
    /** A thread's toggle of its child threads and background commands (UI-1064, UI-1073). */
    collapseChildren: (subagents: number, commands: number, title: string) =>
      `Hide the ${nestedRows(subagents, commands)} of \u201c${title}\u201d`,
    expandChildren: (subagents: number, commands: number, title: string) =>
      `Show the ${nestedRows(subagents, commands)} of \u201c${title}\u201d`,
    /** A background command of a thread's agent in the column (UI-1070..UI-1072). */
    agentJob: {
      /** The row's meta once the job ended. */
      outcome: (state: "completed" | "failed" | "cancelled", exitCode: number | null) =>
        state === "cancelled" ? "stopped" : exitCode === null ? "failed" : `exit ${exitCode}`,
      /** The state mark's accessible name. */
      state: { running: "running", completed: "done", failed: "failed", cancelled: "stopped" },
    },
    menu: (name: string) => `Workspace ${name}`,
    rename: "Rename…",
    remove: "Remove…",
    renameLabel: "Workspace name",
    deleteWorkspace: (name: string) => `Delete workspace ${name}…`,
    current: "current workspace",
    /** The "spawned by" filter (UI-240). */
    spawnedFilter: (count: number, title: string) =>
      count === 1
        ? `Show the thread \u201c${title}\u201d spawned`
        : `Show the ${count} threads \u201c${title}\u201d spawned`,
    spawnedBy: (title: string) => `Spawned by ${title}`,
    clearSpawned: "Show every thread",
    /** The notice of a stop with the spawned threads (UI-242). */
    stoppedSpawned: (count: number) => (count === 1 ? "Stopped 1 thread" : `Stopped ${count} threads`),
    /** The tooltip of a thread a declared job made (UI-746). */
    madeByJob: (title: string, job: string) => `${title} · job ${job}`,
    /** Queue backlog indicators in the left column and backlog picker (UI-2117). */
    queueBadge: (count: number, lagging: boolean) => (lagging ? `${count} behind` : `${count} queued`),
    queueDetail: (
      count: number,
      breakdown: string,
      enqueued: number,
      processed: number,
      wait: string,
      lagging: boolean,
    ) =>
      lagging
        ? `${count} queued (${breakdown}) · falling behind: ${enqueued} enqueued, ${processed} processed in last 5m · oldest waiting ${wait}`
        : `${count} queued (${breakdown}) · ${enqueued} enqueued, ${processed} processed in last 5m · oldest waiting ${wait}`,
    laggingCount: (count: number) => (count === 1 ? "1 chat falling behind" : `${count} chats falling behind`),
    filterLagging: "Filter",
    showAll: "Show all",
    backlogEmpty: "No chats have queued messages",
  },
  /** Dragging and moving rows and sections of the left column (UI-620..UI-627). */
  reorder: {
    movedThread: (title: string, place: number, count: number, workspace: string) =>
      `Moved ${title} to position ${place} of ${count} in ${workspace}`,
    movedThreadTo: (title: string, workspace: string, place: number, count: number) =>
      `Moved ${title} to ${workspace}, position ${place} of ${count}`,
    movedWorkspace: (name: string, place: number, count: number) =>
      `Moved workspace ${name} to position ${place} of ${count}`,
    filtering: "Clear the filter to reorder",
  },
  newWorkspace: {
    label: "+ workspace",
    placeholder: "Name or /path",
  },
  draft: {
    empty: "A new thread: send the first message to start it.",
    placeholder: "First message…",
    send: "Start thread",
    sendShort: "Start",
    starting: "Starting thread…",
    preparing: "Preparing message…",
    wait: "Wait for the first message to finish before starting a thread in another workspace.",
    review: "Message not sent. Review the remaining attachments and send again.",
    removed: (sent: boolean) =>
      sent
        ? "Your message was accepted, but the thread left the list. We kept your draft. Check your threads before sending again."
        : "The thread was created, but it left the list. Check your threads before starting another.",
    receiptFailed: (why: string) =>
      `The thread was created, but a widget could not update. Check the thread before sending again. ${why}`,
    needAccount: "Choose an account to send",
    maybeSent: (why: string) =>
      `Your first message may have been sent. Check your threads before sending again. ${why}.`,
  },
  standalone: {
    open: "Open the view on its own, without a thread or draft (:app-standalone)",
    navigation: "Standalone view navigation",
    invalidAddress: "This standalone view address is invalid.",
    back: "Back to threads",
    newThread: "New thread",
  },
  launch: {
    /** `omfp desktop --workspace` naming no workspace of the daemon (UI-214). */
    unknownWorkspace: (name: string) => `No workspace named “${name}”: give its id, name or folder.`,
    draftDestinationChanged: (name: string) =>
      `“${name}” no longer refers to the same workspace. Your unsent draft kept its original destination.`,
  },
  connection: {
    connecting: "Connecting to the daemon…",
    reconnecting: (seconds: number, attempt: number) =>
      `Connection lost. Reconnecting in ${seconds} s (attempt ${attempt})…`,
    unauthenticated: "The daemon rejected the access token. Open the link printed by `omfp daemon`.",
    versionMismatch: (message: string) =>
      `The daemon speaks another protocol version: ${message}. Reload this window: the daemon serves the app that fits it.`,
    closed: "Disconnected from the daemon.",
    signInExpired: "Your sign-in has expired.",
    signIn: "Sign in",
    awaitingOne: "1 thread awaits input",
    awaitingMany: (count: number) => `${count} threads await input`,
    threadState: (title: string, state: string) => `${title}: ${state}`,
  },
  updates: {
    ready: "omfp was updated.",
    reload: "Reload",
    done: "You are on the updated omfp.",
    waiting: (title: string | null) =>
      `${title === null ? "The installed version" : `Update “${title}”`} starts when nothing is running.`,
    restart: "Restart now",
    previous: "This is omfp before the last update.",
    undo: "Undo the update",
    tryAgain: "Open the updated omfp",
    undoCommand: "Go back to omfp before the last update",
    reloadFailed: "Couldn’t reload. Your work is still here. Try again.",
    saveFailed: "Couldn’t save drafts on this device. They’re still here. Check storage and retry.",
    changed: "Your draft changed while saving. Reload when you’re ready.",
    attachments: "An attachment isn’t ready. Check your draft and try again.",
    starting: "A chat is starting. Wait for it to finish, then reload.",
    loginChanged: "Your sign-in changed. Copy your drafts before reopening omfp.",
    earlierDraft: "An earlier draft is waiting. Copy this message before reopening omfp to recover it.",
    readFailed: "Couldn’t open the saved draft. Reopen omfp to try again.",
    restoreFailed: "Couldn’t restore your draft. Check the chat before sending again.",
  },
  token: {
    title: "Connect to the daemon",
    help: "Open the link printed by `omfp daemon`, or paste the access token from its data directory.",
    label: "Access token",
    rejected: "The daemon rejected this token.",
    submit: "Connect",
  },
  handoff: {
    title: "Continue this chat",
    access: "Access and account",
    linked: "Changing access starts a linked chat. This chat keeps its profile.",
    native: "Full YOLO changes approvals. Editing panels needs OMFP tools alongside native tools.",
    setup: (mode: HarnessIdentity["access"]) =>
      `No matching ${modeName(mode)} profile. The owner can add one in harnesses.json with access “${mode}”.`,
    pickMode: (mode: HarnessIdentity["access"]) => `Choose a ${modeName(mode)} profile below.`,
    chooseMode: (p: HarnessIdentity) => `Select ${profileAccess(p)} · ${p.id}`,
    target: "Account or machine",
    another: "Choose the account on arrival",
    peer: (node: string, project: string) => `${node} · ${project}`,
    forward: (name: string) => `Open ${name} ↗`,
    back: (name: string) => `Return to ${name} ↗`,
    destinationScope:
      "Only this text goes to the other machine. Its files stay separate. Review there before starting.",
    unavailable: "Cannot confirm this link. Open the inbox or ask for a new handoff.",
    noLinks: "Cannot load paired machines. Reopen this chat to try again.",
    sendDraft: "Send draft",
    sent: "Draft sent. Open it here or use the other machine’s inbox within 24 hours.",
    retryDraft: "Delivery is unconfirmed. Check the other inbox or retry this draft.",
    review: "Review handoff",
    inbox: "Handoff inbox",
    copy: "Copy chat link",
    openLocal: (name: string) => `Open ${name}`,
    action: "Choose another account here or send a draft to a paired machine.",
    inboxRow: (node: string, project: string, local: string | undefined) =>
      local && local !== project ? `${node} · ${project} → ${local}` : `${node} · ${project}`,
    emptyInbox: "No pending handoffs.",
    retry: "Refresh",
    waiting: "Waiting for a connection…",
    loading: "Opening handoff…",
    dismiss: "Discard draft",
    dismissAgain: "Discard for everyone here",
    offline: "Reconnect before sending.",
    project: (name: string) => `Start a new chat in ${name}. Only the text below goes to the agent.`,
    untitled: "local workspace",
    reply: "Last reply",
    last: "Last exchange",
    existing: "Use existing chat",
    newChat: "New chat",
    chooseChat: "Select a chat",
    searchChat: "Search chats",
    chat: "Existing chat",
    copyChat: "Copy into chat",
    place: "Review in the message box before sending.",
    keep: "The inbox keeps the original draft.",
    heading: (note: string) => `From another chat\n\n${note}`,
    recheck: "Could not confirm the draft. Nothing was copied. Reopen it from the inbox and try again.",
    occupied: "This chat already has a draft. Send or clear it in that chat first.",
    changed: "The chat or handoff changed. Nothing was copied. Check the inbox and the chat before trying again.",
    recent: "Recent chat",
    omitted: "Showing the newest text that fits. Check the beginning before you send.",
    empty: "No completed chat text in this selection. Write a note or choose another range.",
    history: "Only chat text is copied. Check it before sending.",
    from: (name: string) => `From ${name}`,
    destination: "Destination account",
    prompt: "Context and next steps",
    scope: "The new thread shares these files. You can return to this chat.",
    whole: "Include the whole chat",
    wholeHint: "The new agent gets every message, and a file with the tool calls and results.",
    textOnly: "Without the whole chat, the new agent gets only the text above.",
    resume: "Continue where this chat stopped.",
    piSupervised: "Pi · Supervised",
    piFull: "Pi · Full YOLO",
    full: "Full YOLO can run commands as the local user without asking.",
    send: "Start thread",
    close: "Close",
    uncertain: "A new thread may have started. Check the thread list before sending again.",
    missing: "Original thread unavailable",
    returnTo: (title: string) => `Return to ${title}`,
    lineage: (title: string) => `Handed off from ${title}`,
    size: "Select up to 65,536 characters. Remove any null characters.",
  },
  header: {
    /** The icon button counting running background work beside the model (UI-274), and its tooltip (UI-747). */
    inBackground: (count: number) => `${count} background ${count === 1 ? "command runs" : "commands run"}: show them`,
    /** A thread a declared job made (UI-746): its provenance, and the button revealing the jobs. */
    madeByJob: (job: string) => `job ${job}`,
    showJobs: (job: string) => `Made by job ${job}: show the jobs`,
    rename: "Rename",
    renameLabel: "Title",
    save: "Save",
    cancel: "Cancel",
    model: "Model",
    modelPlaceholder: "Model…",
    profile: "Harness and account",
    chooseAccount: "Select account",
    loadingAccounts: "Loading accounts…",
    loadingAccountsShort: "Loading…",
    noProfiles: "No native profiles for this workspace",
    setupProfiles:
      "Choose a separate profile on this machine for Claude Code, Codex or Antigravity. Use that profile’s CLI sign-in, then add the profile to harnesses.json.",
    pi: "Pi",
    piSignIn: "Use :login in omfp to sign in to a provider.",
    profileTitle,
    profileLocation: (p: HarnessIdentity) => `${p.account} on ${p.node}`,
    profileAccess,
    accessName: modeName,
    profileIdentity,
    profileName: (p: HarnessIdentity) => [profileIdentity(p), profileAccess(p)].join(" · "),
    profileScope,
    profileInfo: (p: HarnessIdentity) =>
      [
        profileSignIn[p.kind],
        profileScope(p),
        p.access === "full" ? "Unattended access as the local user" : "Harness permissions",
      ].join(" · "),
    staleProfile: "Unavailable. Choose a current profile.",
    profileError: "Cannot read the harness list. Refresh the profiles before choosing an account.",
    searchModels: "Search models",
    thinking: "Thinking level",
    thinkingPlaceholder: "Thinking…",
    /** The chip of a thread whose approval mode is not `yolo` (UI-1052), and its tooltip. */
    approvals: (mode: string) => `asks: ${mode}`,
    approvalsDescription: (mode: string) =>
      `Approval mode ${mode}: some tool calls wait for your answer. Change it with :approvals <mode>.`,
    contextUsage: "Context window usage",
    context: (percent: number, window: string) => `${percent}% of ${window}`,
    compactionThreshold: (tokens: number) => `Auto-compaction threshold: ${tokens.toLocaleString("en-US")} tokens`,
    /** The session's own cost, then its subagents' when they spent (UI-690), as omp's status line shows them. */
    cost: (session: string, subagents: string | undefined) =>
      subagents === undefined ? session : `${session} (+${subagents})`,
    costDescription: (session: string, subagents: string | undefined) =>
      subagents === undefined ? `Cost: session ${session}` : `Cost: session ${session}, subagents ${subagents}`,
    /** Ends the thread's omp process (UI-524); the composer's Abort stops only the turn. */
    stop: "Stop process",
    restart: "Restart",
    archive: "Archive",
    unarchive: "Unarchive",
    delete: "Delete",
    noThread: "No thread selected",
    /** The compact header's `⋯` button and the popover it opens (UI-202). */
    more: "More thread actions",
    moreTitle: "Thread",
    /** Log in beside a failed start that says omp needs a login, and in an empty model list (UI-387, UI-388). */
    logIn: "Pi login",
    logInHint: "pi has no model it can use: log in to a provider",
    /** The model list's last entry (UI-030). */
    logInAnother: "Log in to a Pi provider…",
    noModels: "No models",
    /** The saved model of a thread whose omp could not start, absent from the usable models (UI-751). */
    unavailableOption: (model: string) => `${model} (unavailable)`,
    modelUnavailable: (model: string) =>
      `The saved model ${model} is unavailable. Choose another model or log in to resume this conversation.`,
  },
  /** The model switcher in the message box (UI-2052..UI-2054). */
  switcher: {
    label: "Model and effort",
    automatic: (left: number, model?: string) =>
      `Auto · ${model ? `${model} · ` : ""}${left < 0.1 ? "<0.1" : Number(left.toFixed(1))}% left`,
    chooseManually: "The default is unavailable. Choose an account and model to send this draft.",
    noAllowance: "No fresh plan allowance. Choose an account and model.",
    unavailable: "Default unavailable. Choose another account or model.",
    pin: "Use for new chats",
    pinned: "Default for this workspace in this browser",
    reset: "Use automatic",
    unpin: "Clear default",
    forWorkspace: "New chats in this workspace and browser",
    effort: "Effort",
    isDefault: "Default",
    noEffort: "This model has no effort setting.",
    older: (count: number) => `Show ${count} more`,
    loading: "Loading models…",
    noMatch: "No model matches",
    noList: "This account lists no models; it uses its own default.",
    listFailed: "Cannot read this account’s models; it uses its own default.",
    piDefault: "Pi default",
    piDetail: "Provider logins in omfp",
    bound: (account: string) => `This chat stays on ${account}.`,
    otherAccount: "Other account…",
  },
  deleteWorkspace: {
    title: (name: string) => `Delete workspace \u201c${name}\u201d?`,
    message: (path: string) =>
      `Its folder ${path} is deleted with everything in it; linked folders are kept (only the link is removed).`,
    threads: (count: number) => (count === 1 ? "It still has 1 thread:" : `It still has ${count} threads:`),
    deleteThreads: "Delete these threads too (their history is removed for good)",
    confirm: "Delete",
    cancel: "Cancel",
  },
  workspace: {
    label: "Workspace",
    none: "No workspace selected",
    rename: "Rename",
    nameLabel: "Workspace name",
    save: "Save",
    path: "Folder",
    copyPath: "Copy folder path",
    copied: "Folder path copied",
    folders: "Folders",
    noFolder: "no folder",
    shared: (count: number) => `shared by ${count} threads`,
    sharedHint: "Several threads work in this directory: their changes mix.",
    linkTarget: (target: string) => `→ ${target}`,
    linkHint: "A link to a folder elsewhere",
  },
  changes: {
    label: "Changes",
    none: "No workspace selected",
    noRepos: "No repository in this workspace",
    /** While discovery or the first status jobs are running. */
    searching: "Looking for git repositories…",
    discoveryFailed: (error: string) => `Cannot discover git repositories: ${error}`,
    /** The mark of the workspace folder's own repository (UI-341). */
    workspace: "workspace",
    workspaceLabel: (name: string) => `${name}, the workspace folder`,
    refresh: "Refresh the changes",
    loading: "Reading the git status…",
    /** A repository whose status could not be read, with git's error. */
    failed: (error: string) => `Cannot read the git status: ${error}`,
    /** A job that failed without a word on its standard error. */
    exited: (code: number | null, signal: number | null) =>
      signal === null ? `exited with code ${code ?? "?"}` : `stopped by signal ${signal}`,
    /** A status longer than the job keeps: its start, with the repository it names, was dropped. */
    tooLong: "too many changes to list (the git status is longer than a job keeps)",
    detached: "detached",
    clean: "clean",
    aheadBehind: (ahead: number, behind: number) => `↑${ahead} ↓${behind}`,
    files: (count: number, additions: number, deletions: number) =>
      `${count} ${count === 1 ? "file" : "files"} +${additions} −${deletions}`,
    loadingDiff: "Reading the diff…",
    /** A file whose diff could not be read, with git's error. */
    diffFailed: (error: string) => `Cannot read the diff: ${error}`,
    /** The disclosure grouping the clean repositories (UI-342). */
    cleanRepos: (count: number) => (count === 1 ? "1 clean repository" : `${count} clean repositories`),
    truncated: "The diff is too large and was cut.",
    /** One letter per kind of change, as `git status --short` writes them. */
    status: { added: "A", modified: "M", deleted: "D", untracked: "U" },
    statusLabel: {
      added: "added",
      modified: "modified",
      deleted: "deleted",
      untracked: "untracked",
    },
    diffLabel: (path: string) => `Diff of ${path}`,
    open: (path: string) => `Open ${path}`,
  },
  /** `omfp:background` (UI-271..UI-273, UI-641..UI-643). */
  background: {
    label: "Background",
    noThread: "No thread selected",
    none: "Nothing runs in the background",
    noneHint: "Background commands of the agent appear here; its subagents are threads nested under it.",
    showJob: (id: string) => `Show the card of background command ${id}`,
    state: { running: "running", completed: "done", failed: "failed", cancelled: "cancelled" },
    stopRequested: "stop requested",
    stop: "Stop",
    /** The finished rows' heading and their Clear finished (UI-641, UI-642). */
    finished: "Finished",
    clearFinished: "Clear finished",
    /** The collapsed group of the older finished rows (UI-641). */
    older: (count: number) => `Finished (${count})`,
  },
  /** `omfp:jobs`, the left column's job counts and the job commands (UI-740..UI-745). */
  jobs: {
    label: "Jobs",
    noWorkspace: "No workspace",
    loading: "Reading the jobs…",
    none: "No jobs",
    noneHint:
      "Declare jobs in .omfp/init.ts with ctx.jobs.define: commands, prompts or code run by hand, on a schedule or kept running as services.",
    openFile: "Open init.ts",
    /** The tooltip and name of a workspace's job marks (UI-740), its parts joined by ` · `. */
    counts: (total: number, parts: string) => `${total} ${total === 1 ? "job" : "jobs"}: ${parts}`,
    countService: (count: number) => `${count} ${count === 1 ? "service" : "services"}`,
    countSchedule: (count: number) => `${count} scheduled`,
    countManual: (count: number) => `${count} manual`,
    countRunning: (count: number) => `${count} running`,
    countFailed: (count: number) => `${count} failed`,
    /** The threads listed under the jobs (UI-992) awaiting the user, or failed (UI-995). */
    countThreadsAwaiting: (count: number) => `${count} ${count === 1 ? "thread" : "threads"} awaiting input`,
    countThreadsFailed: (count: number) => `${count} ${count === 1 ? "thread" : "threads"} failed`,
    /** A job's row in the left column while one of its threads awaits the user or failed (UI-995). */
    threadState: { awaiting: "thread awaiting input", failed: "thread failed" },
    invalid: (error: string | undefined) =>
      error === undefined ? "job declarations refused" : `job declarations refused: ${error}`,
    /** A row's trigger (UI-742). */
    manual: "manual",
    schedule: (cron: string, next: string | undefined) => (next === undefined ? cron : `${cron} · next ${next}`),
    service: (restart: "always" | "on-failure") =>
      `service · restart ${restart === "always" ? "always" : "on failure"}`,
    prompt: (thread: "new" | "reuse") => `prompt · ${thread === "new" ? "new thread" : "reuse thread"}`,
    /** A row's state (UI-742). */
    status: {
      running: (duration: string | undefined) => (duration === undefined ? "running" : `running ${duration}`),
      waiting: (at: string | undefined) => (at === undefined ? "waiting" : `waiting · restart ${at}`),
      stopped: "stopped",
      disabled: "disabled",
      idle: "idle",
    },
    /** A scheduled job's next time, at the end of its row in the left column (UI-740). */
    next: (when: string) => `next ${when}`,
    /** A run's end (UI-742, UI-743). */
    runStatus: {
      running: "running",
      succeeded: "succeeded",
      failed: "failed",
      killed: "killed",
      skipped: "skipped",
      interrupted: "interrupted",
    },
    exit: (code: number) => `exit ${code}`,
    signal: (signal: number) => `signal ${signal}`,
    lastRun: (when: string, outcome: string) => `last ${when}: ${outcome}`,
    never: "never ran",
    /** What started a run (UI-743). */
    trigger: {
      manual: "by hand",
      schedule: "scheduled",
      missed: "missed time",
      service: "service",
      start: "transient",
    },
    startedBy: (who: string) => `by ${who}`,
    /** Who asked for a run (its `startedBy`, DMN-330). */
    who: { user: "you", mcp: "an MCP client", agent: (title: string) => title, job: (name: string) => `job ${name}` },
    run: "Run",
    start: "Start",
    stop: "Stop",
    enable: "Enable",
    disable: "Disable",
    runLabel: (name: string) => `Run ${name}`,
    startLabel: (name: string) => `Start ${name}`,
    stopLabel: (name: string) => `Stop ${name}`,
    /** A job's row in the left column: selects its thread (UI-993). */
    openThreadLabel: (name: string) => `Open the thread of ${name}`,
    enableLabel: (name: string) => `Enable ${name}`,
    disableLabel: (name: string) => `Disable ${name}`,
    runs: (name: string) => `Runs of ${name}`,
    noRuns: "No runs yet",
    readingRuns: "Reading the runs…",
    loadOlder: "Load older",
    output: (id: string) => `Output of run ${id}`,
    openThread: (title: string) => `Open ${title}`,
    ended: (start: string, end: string) => `${start} – ${end}`,
    /** Commands and init files acting on a job (UI-745, UI-748). */
    started: (name: string) => `${name} started`,
    notRunning: (name: string) => `${name} is not running`,
    unknown: (name: string) => `No job ${name} in this workspace`,
    needsName: "Name a job of the current workspace",
  },
  /** Permission requested by a desktop web guest (UI-1708). */
  guestMedia: {
    title: "Media permission",
    request: (devices: string) => `wants to use your ${devices}.`,
    device: { camera: "camera", microphone: "microphone" },
    and: " and ",
    remember: "Remember for this site",
    block: "Block",
    allow: "Allow",
  },
  /** Closing a thread whose agent's commands or subagents still run (UI-744, AGT-424). */
  closeRuns: {
    title: (title: string, runs: number, children: number) =>
      `\u201c${title}\u201d still runs ${runs === 0 ? "subagents" : children === 0 ? "commands" : "commands and subagents"}`,
    message: (runs: number, children: number) => {
      const commands = runs === 1 ? "a command" : `${runs} commands`;
      const subagents = children === 1 ? "a subagent" : `${children} subagents`;
      const what = children === 0 ? commands : runs === 0 ? subagents : `${commands} and ${subagents}`;
      const one = runs + children === 1;
      return `Its agent started ${what} that still ${one ? "runs" : "run"}. Stop ${one ? "it" : "them"}, or keep ${one ? "it" : "them"} running without the thread?`;
    },
    subagent: "subagent",
    ran: (duration: string) => `running for ${duration}`,
    command: "command",
    stop: "Stop them",
    keep: "Keep them running",
    cancel: "Cancel",
  },
  /** `omfp:mcp` (UI-290..UI-294). */
  mcp: {
    label: "MCP servers",
    noWorkspace: "No workspace",
    noWorkspaceHint: "Select a thread to see the MCP servers of its workspace.",
    loading: "Loading MCP servers…",
    none: "No MCP servers",
    noneHint: (projectConfig: string) =>
      `Add them to this workspace's ${projectConfig}, as ` +
      '{ "mcpServers": { "<name>": { "command": "<program>", "args": [] } } } or ' +
      '{ "mcpServers": { "<name>": { "type": "http", "url": "<url>" } } }. pi also reads the workspace\'s mcp.json ' +
      "and .mcp.json (Claude Code's), the servers its init.ts declares with ctx.mcp.define, and the daemon's own " +
      "pi-agent/mcp.json.",
    workspaceOnly: "No thread selected: the servers configured for this workspace, not started; Test starts them.",
    notRunning: "The thread is not running: its servers start with it.",
    checked: "Checked by the thread's pi session.",
    notCheckable: "pi loads this server without a check.",
    state: {
      configured: "configured",
      connecting: "connecting…",
      connected: "connected",
      failed: "failed",
      disabled: "disabled",
      checking: "checking…",
      testing: "testing…",
    },
    /** A state `mcp.test` found (UI-1150). */
    tested: (state: string) => `${state} (tested)`,
    test: "Test",
    testLabel: (name: string) => `Test ${name}: start it, list its tools and stop it`,
    testAll: "Test all",
    testAllHint: "Starts every enabled MCP server from the daemon, lists its tools and stops it",
    tools: (count: number) => (count === 1 ? "1 tool" : `${count} tools`),
    openSource: (path: string) => `Open ${path}`,
    checkAgain: "Check again",
    reloadAll: "Reload all",
    reloadAllHint: "Connects every MCP server of the thread's pi session again",
    reconnect: "Reconnect",
    reconnectLabel: (name: string) => `Reconnect ${name} in the thread's pi session`,
    /** `/mcp login <name>` in the thread (UI-348). */
    reauthorize: "Reauthorize",
    reauthorizeLabel: (name: string) => `Reauthorize ${name} (sends /mcp login ${name} to the thread)`,
  },
  /** `omfp:debug` (UI-946..UI-950). */
  debug: {
    label: "Debug session",
    noThread: "No thread selected",
    none: "No debug session",
    noneHint: "The agent's debug tool fills it when it runs a program under a debugger.",
    stoppedAt: "Stopped at",
    stack: "Stack",
    variables: "Variables",
    breakpoints: "Breakpoints",
    noStack: "The agent has not read the stack at this stop.",
    noVariables: "The agent has not read variables at this stop.",
    noBreakpoints: "No breakpoints",
    unverified: "unverified",
    unnamedFrame: "(unnamed frame)",
    exitCode: (code: number) => `exit code ${code}`,
    reason: (reason: string) => `on ${reason}`,
    status: {
      launching: "launching",
      configuring: "configuring",
      stopped: "stopped",
      running: "running",
      terminated: "terminated",
    } as Readonly<Record<string, string>>,
  },
  /** `omfp:canvas`, the default view's empty side panel (UI-1000, UI-1767). */
  canvas: {
    title: "This panel is empty",
    native: (profile: HarnessIdentity) =>
      `${harnessNames[profile.kind]} uses native tools only on this profile. It can’t edit this panel.`,
    install: (pi: boolean) =>
      `To fill it, choose ${pi ? "Pi or " : ""}a profile marked “OMFP tools” in a new thread, or ask the workspace owner to add a widget.`,
    body: "Ask the agent to fill it: GitHub or Linear issues, the git diff, the repos in your workspace, anything. It can add tabs or remove the panel too. The limit is your imagination (or your agent's 😄).",
    views: "Each workspace can have several views; this is the default one.",
    tour: "New here? Ask the agent for a crash course on what omfp can do, from views and scheduled jobs to modal (vim-like) keybindings.",
  },
  /** `omfp:todos` (UI-1264). */
  todos: {
    label: "Todos",
    noThread: "No thread selected",
    none: "No todo list",
    noneHint: "The agent's todo tool fills it.",
    taskStatus: {
      pending: "pending",
      in_progress: "in progress",
      completed: "done",
      abandoned: "abandoned",
    } as Readonly<Record<string, string>>,
  },
  /** `omfp:tree` (UI-083). */
  tree: {
    label: "Session tree",
    noThread: "No thread selected",
    loading: "Reading the session tree…",
    empty: "Nothing in this session yet",
    refresh: "Refresh the tree",
    tools: (names: readonly string[]) => (names.length === 0 ? "(no text)" : `→ ${names.join(", ")}`),
    branchSummary: (summary: string) => `Branch summary: ${summary}`,
    compaction: (summary: string) => `Compaction: ${summary}`,
    leaf: "you are here",
    roleUser: "▸",
    roleAssistant: "◆",
    roleSummary: "≡",
    navigate: "Go here",
    navigateLabel: (entry: string) => `Go to ${entry}`,
    summarize: "Summarize and go",
    summarizeLabel: (entry: string) => `Summarize the branch left and go to ${entry}`,
    fork: "Fork from here",
    forkLabel: (entry: string) => `Fork a new thread from ${entry}`,
    labelAction: "Label",
    labelLabel: (entry: string) => `Label ${entry}`,
    labelField: "Label (empty removes it)",
    save: "Save",
    announce: {
      navigated: "Moved in the session tree",
      editorText: "Moved in the session tree; the message is back in the composer",
      cancelled: "Nothing moved",
    },
  },
  /** The mark of a thread created with a tool list (`threads.create`'s `tools`, UI-1240..UI-1242). */
  threadTools: {
    /** The header's short label: how many tools it keeps. */
    label: (count: number) => (count === 0 ? "no tools" : `${count} ${count === 1 ? "tool" : "tools"}`),
    /** The tooltip and accessible name: the allowed tools, or that there is none. */
    tip: (tools: readonly string[]) =>
      tools.length === 0 ? "No tools: this thread's agent can use no tool" : `Only these tools: ${tools.join(", ")}`,
  },
  /** Forking a thread into a new one (UI-660..UI-666). */
  fork: {
    action: "Fork from here",
    actionLabel: (message: string) => `Fork a new thread from \u201c${message}\u201d`,
    forked: (title: string) => `Forked into \u201c${title}\u201d`,
    lineage: (title: string, message: string | undefined) =>
      message === undefined ? `Forked from ${title}` : `Forked from ${title} at \u201c${message}\u201d`,
    goToSource: (title: string) => `Go to ${title}, the thread this one was forked from`,
    noMessage: "Select a message to fork from: j and k move between messages",
    noEntry: "Select a message of the tree to fork from",
    notOnBranch: "That message is not on the session's current branch: open omfp:tree to fork from it",
    noTimestamp: "That message has no time stamp to find it in the session by",
  },
  /** Copying and exporting a conversation (UI-790, UI-791, UI-793). */
  conversation: {
    copy: "Copy conversation",
    code: "Copy snippet",
    copiedCode: "Copied the snippet",
    export: "Export",
    copied: "Copied the conversation",
    copiedMessage: "Copied the message",
    exported: (file: string) => `Exported \u201c${file}\u201d`,
    notLoaded: "The conversation has not loaded yet",
  },
  /** omfp's context menu on messages, files and threads (UI-314..UI-319). */
  contextMenu: {
    label: (kind: string) => `${kind.charAt(0).toUpperCase()}${kind.slice(1)} menu`,
    fork: "Fork from here",
    copyMessage: "Copy",
    open: "Open",
    copyPath: "Copy path",
    archive: "Archive",
    unarchive: "Unarchive",
    openWindow: "Open in a new window",
    copyConversation: "Copy conversation",
    export: "Export",
    /** The text menu of the desktop window (UI-1006). */
    cut: "Cut",
    copy: "Copy",
    paste: "Paste",
    selectAll: "Select all",
    refused: (item: string) => `${item} did nothing: the window refused it`,
    /** The menu over a web page of the Linux desktop window (UI-1007). */
    openLink: "Open link in browser",
    copyLink: "Copy link",
    copyImage: "Copy image address",
    back: "Back",
    forward: "Forward",
    reload: "Reload",
    noTarget: "Focus a message (j and k), a web link, a file or a thread to open its menu",
    noPath: "Focus a file's path to copy it, or give one: :copy-path <path>",
    badTarget: (on: unknown) => `A context menu's "on" is "message", "file" or "thread", not ${JSON.stringify(on)}`,
    badItem: (item: unknown) =>
      `A context menu item is a command's id or alias, or { command, title? }, not ${JSON.stringify(item)}`,
  },
  /** Compacting a thread's context on demand (UI-910, UI-1245). */
  compaction: {
    focus: "Focus of the summary",
    focusPlaceholder: "What to keep (optional)",
    compact: "Compact context",
    compacted: (tokensBefore: string | undefined) =>
      tokensBefore === undefined ? "Compacted the context" : `Compacted the context (it held ~${tokensBefore} tokens)`,
    busy: "The thread is working: compact it once its turn ends (Abort ends it now)",
  },
  /** `omfp:activity` (UI-241). */
  activity: {
    label: "Activity",
    empty: "No agent activity yet",
    emptyHint: "What this workspace's agents do through omfp (threads, workspaces, files, jobs) shows here.",
    /** The workspace declares no `activity.list` (no flavor, or its `activity` off). */
    off: "This workspace keeps no activity log: load @omfp/flavor with its activity part.",
    thisThread: "This thread",
    older: "Load older",
    loading: "Reading the activity log…",
    failed: (message: string) => `failed: ${message}`,
    selectThread: (title: string) => `Select ${title}`,
  },
  /** The file viewer and editor (`omfp:file`, UI-110..114). */
  file: {
    noPath: "No file: give this widget a path prop.",
    loading: "Reading the file…",
    loadingEditor: "Loading the editor…",
    previewFailed: (message: string) => `Cannot show the preview: ${message}`,
    missing: (path: string) => `${path} does not exist.`,
    finding: (path: string) => `Looking for ${path} in the workspace…`,
    choosing: (path: string) => `Several files match ${path}: choose one below.`,
    failed: (error: string) => `Cannot read the file: ${error}`,
    label: (path: string) => `File ${path}`,
    editorLabel: (path: string) => `Text of ${path}`,
    diffLabel: (path: string) => `${path} against HEAD`,
    conflictLabel: (path: string) => `${path} on disk against your text`,
    edit: "Edit",
    done: "Done",
    save: "Save",
    diff: "Diff",
    unified: "Unified",
    split: "Side by side",
    layout: "Diff layout",
    /** The toggle between a file's source and its viewer (UI-560), named by the viewer. */
    viewers: { markdown: "Preview", table: "Table", tree: "Tree" },
    previewLabel: (path: string) => `${path} rendered`,
    tableLabel: (path: string) => `${path} as a table`,
    /** The table viewer's line under the table (UI-563, UI-565); `cutSize` when the daemon read only the beginning. */
    tableSummary: (rows: number, columns: number, cutSize: string | undefined) =>
      `${rows} ${rows === 1 ? "row" : "rows"}, ${columns} ${columns === 1 ? "column" : "columns"}${
        cutSize === undefined ? "" : `: the first rows of this ${cutSize} file, which is too large to read whole`
      }`,
    /** The tree viewer (UI-567..569). */
    treeLabel: (path: string) => `${path} as a tree`,
    treeKeys: (count: number) => `${count} ${count === 1 ? "key" : "keys"}`,
    treeItems: (count: number) => `${count} ${count === 1 ? "item" : "items"}`,
    treeDocuments: (count: number) => `${count} documents`,
    treeMore: (count: number) => `Show more (${count} left)`,
    copyPath: "Path",
    copyValue: "Value",
    copyPathLabel: (path: string) => `Copy the path ${path}`,
    copyValueLabel: (path: string) => `Copy the value of ${path}`,
    copiedPath: (path: string) => `Copied the path ${path}`,
    copiedValue: (path: string) => `Copied the value of ${path}`,
    treeFailed: (message: string, line: number, column: number) =>
      `Cannot show this file as a tree: ${message} (line ${line}, column ${column}).`,
    saved: (path: string) => `Saved ${path}`,
    saveFailed: (error: string) => `Cannot save: ${error}`,
    unsaved: "Unsaved changes: save with :w, or drop them with :q!",
    changedOnDisk: "The file changed on disk since you started editing; saving will show both versions.",
    truncated: (size: string) => `Only the beginning of this ${size} file is shown; it cannot be edited here.`,
    /** A file read by its absolute path outside the workspace folder (UI-700): never edited. */
    outside: "Outside the workspace: this file can be read here, not edited.",
    binary: (size: string) => `Binary file (${size}), not shown.`,
    imageLabel: (path: string) => `Image ${path}`,
    baseImage: (path: string) => `${path} at base`,
    slider: "Slider",
    /** The image viewer (UI-548..UI-555). */
    image: {
      zoomIn: "Zoom in",
      zoomOut: "Zoom out",
      fit: "Fit",
      actualSize: "100%",
      toolbar: "Zoom",
      failed: "This window cannot show this image.",
      before: "Base revision",
      after: "Working copy",
      slider: "Base revision | working copy",
    },
    cannotPlay: (kind: "video" | "audio", size: string) => `This window cannot play this ${kind} file (${size}).`,
    playerLabel: (kind: "video" | "audio", path: string) => `${kind === "video" ? "Video" : "Audio"} ${path}`,
    pdfLabel: (path: string) => `PDF ${path}`,
    /** The PDF viewer (UI-543..UI-547). */
    pdf: {
      loading: "Loading the PDF…",
      failed: (error: string) => `Cannot show this PDF: ${error}`,
      zoomIn: "Zoom in",
      zoomOut: "Zoom out",
      fitWidth: "Fit width",
      page: (page: number, pages: number) => `${page} / ${pages}`,
      pageLabel: (page: number) => `Page ${page}`,
      toolbar: "Zoom and pages",
      pages: "Pages",
    },
    noProvider: "No version control provider claims this file.",
    newFile: "Not in the base revision yet: every line is new.",
    conflict:
      "The file changed on disk since you started editing. Left: the file now; right: your text. Nothing was written.",
    keepEditing: "Keep editing",
    overwrite: "Overwrite",
    discard: "Discard mine",
    size: (bytes: number) =>
      bytes < 1024
        ? `${bytes} B`
        : bytes < 1024 * 1024
          ? `${(bytes / 1024).toFixed(1)} KiB`
          : `${(bytes / 1024 / 1024).toFixed(1)} MiB`,
  },
  /** File tabs of the `main` slot, the floating file panel (UI-115) and the file picker (UI-117). */
  files: {
    tabs: "Files",
    close: (name: string) => `Close ${name}`,
    panel: (count: number) => `Open files (${count})`,
    move: "Move the panel (arrow keys)",
    resize: "Resize the panel (arrow keys)",
    minimise: "Minimise the files",
    restore: "Show the files",
    noWorkspace: (path: string) => `No workspace to open ${path} in`,
    picker: (path: string) => `Files matching ${path}`,
    pickerPrompt: "open",
    exact: "exact path",
    suffix: "path ends so",
    basename: "same name",
    fuzzy: "fuzzy path match",
    searching: "Searching workspace files…",
    noMatch: "No file matches",
    moreMatches: "First 50 matches — refine the query to find other files",
    workspaceFolder: "workspace folder",
    mentioned: "in the conversation",
  },
  /** Floating widget panels (UI-230). */
  panels: {
    /** A widget revealed for another workspace than the current one (UI-741). */
    ofWorkspace: (title: string, workspace: string) => `${title} · ${workspace}`,
    move: (title: string) => `Move ${title} (arrow keys)`,
    resize: (title: string) => `Resize ${title} (arrow keys)`,
    minimise: (title: string) => `Minimise ${title}`,
    restore: (title: string) => `Show ${title}`,
    close: (title: string) => `Close ${title}`,
  },
  /** The mode line (UI-098); vim's modes while a file editor has the focus (UI-112). */
  mode: {
    names: { threads: "THREADS", view: "VIEW", insert: "INSERT", cmdline: "COMMAND" },
    vim: { normal: "NORMAL", insert: "INSERT", visual: "VISUAL", replace: "REPLACE" },
    announce: (name: string) => `${name} mode`,
  },
  frame: {
    /** The view tabs of the mode line (UI-301). */
    viewTabs: "Views",
    /** A phone's view button (UI-1003). */
    pickViewLabel: (view: string) => `View: ${view}. Pick another view`,
    invalidView: (error: string) => `The view is invalid, showing the default view: ${error}`,
    dismiss: "Dismiss",
    /** The button of a success toast whose action can be taken back (UI-376). */
    undo: "Undo",
    /** A URL omp opened in a browser (UI-346). */
    openedUrl: (host: string) => `pi opened ${host} in the browser`,
    commandLine: "Command line",
    /** The completion menu's `╭─` title and its key row (UI-168). */
    commandMenu: "commands",
    choiceRemoved: "That choice is no longer available. Choose again or edit the command.",
    choiceChangedOnFocus:
      "The choice changed while returning focus. Nothing ran. Open the command line and choose again.",
    commandKeys: { complete: "complete", run: "run", cancel: "cancel" },
    pickerKeys: { move: "move", preview: "preview", choose: "confirm" },
    noViewMatch: "No view matches",
    unknownCommand: (name: string) => `Unknown command: ${name}`,
    scopedCommand,
    defaultView: "Default",
    /** A window whose user init file declares nothing: no flavor loaded. */
    noFlavor:
      'No flavor loaded: this is omfp\'s core. Add `ctx.plugin(flavor)` (`import flavor from "@omfp/flavor"`) to ' +
      "~/.config/omfp/init.ts for the threads column, the keys and the widgets, then run :reload-init. ",
    noFlavorClose: "Hide",
    /** The label of a tab or panel a reveal opened for one instance of a widget (UI-1105). */
    instanceTitle: (title: string, instance: string) => `${title} · ${instance}`,
    /** Tab labels of the built-in widgets without a `title` prop (AGT-010). */
    widgetTitles: {
      "omfp:header": "Header",
      "omfp:chat": "Chat",
      "omfp:thinking": "Thinking",
      "omfp:transcript": "Transcript",
      "omfp:interactions": "Interactions",
      "omfp:composer": "Composer",
      "omfp:workspace": "Workspace",
      "omfp:changes": "Changes",
      "omfp:canvas": "Canvas",
      "omfp:file": "File",
      "omfp:background": "Background",
      "omfp:jobs": "Jobs",
      "omfp:todos": "Todos",
      "omfp:debug": "Debug",
      "omfp:tree": "Tree",
      "omfp:activity": "Activity",
      "omfp:mcp": "MCP servers",
      "omfp:terminal": "Terminal",
      "omfp:web": "Web",
    } as Readonly<Record<string, string>>,
  },
  /** The narrow and mobile frame (UI-200..UI-205). */
  responsive: {
    strip: "Threads column",
    showThreads: "Show threads",
    hideThreads: "Hide threads",
    hidePanel: "Hide panel",
    showPanel: "Show panel",
    version: (omfp: string) => `v${omfp}`,
    /** `omp` is the agent's name and version as the daemon reports it (`pi 1.7.0`). */
    versions: (omfp: string, omp: string) => `omfp ${omfp} · ${omp}`,
    areas: "Areas",
    threads: "Threads",
    chat: "Chat",
    side: "Side",
    leftSplitter: "Resize the threads column",
    tabs: (container: string, path: string) => `${container} ${path}`,
  },
  /** Answers to the daemon's requests for an agent (UI-352, UI-1210): never shown in the window. */
  windowRequests: {
    unknown: (name: string) =>
      `no command ${JSON.stringify(name)}: windows.state lists the commands init files and widgets add, omfp://keymap the built-ins`,
    scoped: (name: string, scope: string) => `${scopedCommand(JSON.stringify(name), scope)}; run a global command`,
    disabled: (id: string) => `${id} is disabled now`,
    unknownWidget: (reference: string) => `this window does not know ${reference} yet`,
  },
  layout: {
    splitter: (container: string, path: string, index: number) => `Resize ${container} ${path} at ${index}`,
    noView: (id: string) => `No view ${id}`,
    /** `:widget add` on a view that exists only in code (UI-300). */
    codeInit: (id: string, file: string) =>
      `View ${id} comes from ${file}: add the widget there (layout.addTab), :widget add changes only the workspace's views`,
    invalidManifest: "The layout cannot change while the views manifest is invalid: fix it first",
    loading: "The views of this workspace are still loading",
    noWorkspace: "No current workspace",
    reset: "Views reset to what the init files declare",
    /** Closing a tab of a view's layout (UI-375, UI-376). */
    noTab: (id: string) => `View ${id} no longer has that tab: the views changed meanwhile`,
    closed: (title: string) => `Closed ${title}`,
    closeStale: (title: string) => `${title} not closed: the views changed meanwhile, close it again`,
    undoStale: (title: string) => `Nothing restored: the views changed since ${title} was closed`,
    /** Closing a tab the init files declare hides it in this window only (UI-1130, UI-1131). */
    hidden: (title: string) => `Closed ${title} in this window; :tabs-restore shows it again`,
    restore: (titles: readonly string[]) => `Show the tabs closed in this window again: ${titles.join(", ")}`,
    /** A view live changes made different from what the init files declare (UI-1133). */
    live: (title: string) =>
      `${title} has live changes (views.set, views.mount, :widget add, a closed tab) in every window: :view-reset goes back to what the init files declare`,
  },
  /** The ways of working the user's init file declares (UI-1880). */
  modus: {
    general: "General",
    generalDescription: "The workspace's own views and keys, without a modus",
    description: "Its own views and keys over the same threads and data",
    switchTo: (title: string) => `Modus: ${title}`,
    current: (title: string) => `Modus: ${title} (current)`,
  },
  /** `:view-reset` asks first (UI-1104): it drops every live change to the workspace's views. */
  resetViews: {
    title: "Reset the views?",
    message:
      "The workspace's views go back to what its init files declare, in every window: mounted and added widgets, floating panels and closed tabs are lost, also after a restart, and this window shows the tabs it closed again. To keep a change, declare it in .omfp/init.ts.",
    confirm: "Reset",
    cancel: "Cancel",
  },
  widgetCopy: {
    usage: "Usage: :widget add <reference> | :widget copy <reference> [<name>]",
    /** The live manifest lasts until the next reload (DMN-977): only init files keep a layout (UI-300). */
    added: (reference: string, view: string) =>
      `Added ${reference} to view ${view} until the next reload; declare it in .omfp/init.ts to keep it`,
    copied: (name: string) => `Copied to ./widgets/${name}`,
  },
  reloadInit: {
    /** Every init file loaded again (UI-904). */
    done: (files: number) => `Evaluated ${files} init file${files === 1 ? "" : "s"} again`,
    /** The first init file that failed, and how many did. */
    failed: (file: string, message: string, more: number) =>
      `${file} failed to load: ${message}${more > 0 ? ` (and ${more} more)` : ""}`,
  },
  /** `:approvals [mode]` (UI-1050). */
  /** `:tag` and `:untag` (UI-2080). */
  tags: {
    now: (tags: string) => `Thread tagged ${tags}`,
    none: "The thread has no tags",
  },
  approvals: {
    current: (mode: string) => `This thread's approval mode: ${mode}`,
    set: (mode: string) => `Approval mode set to ${mode}`,
    unknown: (mode: string) => `Unknown approval mode ${mode}: use yolo, write, always-ask or always-ask-cached`,
  },
  settings: {
    setUsage:
      "Usage: :set <key>=<value> (density, font_size, motion, notifications, theme, skin, recent_threads, fonts.prose|ui|code, delete_archived_after, keymap[.<mode>].<keys>)",
    unknownKey: (key: string) => `Unknown setting: ${key}`,
    themeUsage:
      "Usage: :theme [system|light|dark] [<theme>] (synth, catppuccin, gruvbox, tokyo-night, nord, solarized, rose-pine, graphite, paper, clay, primer, accent, matugen: the user theme file, Synth without one)",
    unknownTheme: (word: string) => `Unknown colour scheme or theme: ${word}`,
    invalidValue: (key: string, value: string) => `Invalid value for ${key}: ${value === "" ? "(empty)" : value}`,
    /** `Settings.error` (DMN-1272): the user's init file failed to load in the daemon's user host. */
    error: (message: string) => `Your init.ts failed to load, its settings do not apply: ${message}`,
  },
  /** Logging in to a provider (UI-380..UI-389). */
  login: {
    logIn: "Pi login",
    noProviderLogin:
      "This window cannot sign in to a provider. Check the selected profile in its CLI on the machine that runs it.",
    /** An error toast's text when omp needs a login (UI-451); omp's own output goes under Details. */
    noModel: "No model available: log in to a provider.",
    noCredential: (provider: string) => `No credential for ${provider}: log in to use its models.`,
    details: "Details",
    /** The provider picker (UI-382). */
    pickerTitle: "Log in to a Pi provider",
    pickerLabel: "Pi providers",
    providerLabel: "Pi provider",
    nativeSignIn:
      "Claude Agent SDK, Codex app-server and Antigravity (agy acp) use separate CLI sign-ins. Select + thread to choose a profile.",
    loadingProviders: "Asking Pi which providers it can log in to…",
    noProviders: "Pi offers no provider to log in to",
    providersFailed: (message: string) => `Could not list the providers: ${message}`,
    authenticated: "logged in",
    unavailable: "not available here",
    cancel: "Cancel",
    /** The progress toast while `auth.login` runs (UI-383). */
    progress: (name: string) => `Logging in to ${name}… finish in your browser`,
    /** The same while it asks for an API key (UI-1726). */
    progressKey: (name: string) => `Logging in to ${name}…`,
    cancelLogin: "Cancel",
    cancelLoginLabel: (name: string) => `Cancel the login to ${name}`,
    /** The opened-URL toast of a login (UI-380). */
    url: (name: string, host: string) => `Log in to ${name} at ${host}`,
    /** The paste dialog of a `login_input` (UI-1606). */
    inputTitle: (name: string) => `Log in to ${name}`,
    pageStep: (name: string, host: string) => `Sign in to ${name} at ${host}, then paste the code below.`,
    openPage: "Open the login page",
    submit: "Continue",
    /** Outcomes (UI-385, UI-386). */
    loggedIn: (name: string) => `Logged in to ${name}`,
    removed: (name: string, count: number) =>
      `Logged out of ${name}: removed ${count} stored ${count === 1 ? "credential" : "credentials"}.`,
    removedNone: (name: string) => `pi held no stored credential of ${name}.`,
    stillAuthenticated: (name: string, source: string) => `${name} still authenticates with ${source}.`,
    logoutUsage: "Usage: :logout <provider>",
  },
  /** The first run's welcome when omp has no usable model (UI-500, UI-501). */
  welcome: {
    title: "Welcome to omfp",
    why: "pi, the agent behind omfp, has no model it can use yet. Log in to a provider to start your first thread.",
    withProfiles:
      "Claude Code, Codex and Antigravity use separate CLI sign-ins and work without a Pi login. Select + thread, then choose a profile from the Pi menu (Harness and account). To use Pi, log in to a provider.",
    logIn: "Log in to a Pi provider",
    keysBefore: "Or add an API key, like ",
    /** An entry of the file, which is JSON. */
    keysExample: '{ "google": { "type": "api_key", "key": "…" } }',
    keysIn: ", to ",
    keysAfter: ", then:",
    checkAgain: "Check again",
    stillNone: "Still no model pi can use.",
  },
  /** Notices in the mode line and system notifications (UI-096, UI-192). */
  notices: {
    attention: "needs you",
    failed: "failed",
    finished: "finished its turn",
    open: "Open the newest notice",
    announce: (title: string, body: string) => `${title} ${body}`,
    /** An agent's notification about a thread the window does not show: the thread, then the agent's title (UI-937). */
    agentTitle: (thread: string, title: string) => `${thread}: ${title}`,
  },
  /** `:push` and the automatic subscription (UI-1015, UI-1016). */
  push: {
    on: "Push notifications on for this browser: it gets them while no omfp window has the focus",
    off: "Push notifications off for this browser",
    unsupported: "This window cannot get push notifications",
    blocked: "Notifications are blocked for this site: allow them in the browser's site settings, then :push on",
    unasked: "Notifications are not allowed yet: :push on asks",
    usage: "Usage: :push [on|off]",
    noKeys: "the browser's subscription has no keys",
    failed: (message: string) => `Push notifications: ${message}`,
  },
  /** The window's messages (UI-521..UI-523): the notices and toasts that went by. */
  messages: {
    title: "Messages",
    /** The mode line's button that opens them. */
    open: "Messages",
    empty: "No messages yet: notices and the results of your actions land here.",
    close: "Close",
    /** A message's kind, after `◆` in its tone's color: a notice (its text says what happened), or a toast's. */
    kinds: {
      attention: "notice",
      failed: "notice",
      finished: "notice",
      info: "notice",
      success: "done",
      error: "error",
    },
  },
  commands: {
    new: "New thread in the current workspace",
    newWorkspace: "New workspace",
    rescan: "Rescan the current workspace",
    reloadInit: "Evaluate the init files again (the current workspace; `all`: every workspace)",
    archive: "Archive the thread",
    unarchive: "Unarchive the thread",
    delete: "Delete thread now",
    deleteDescription:
      "Immediately removes the thread's history without confirmation; its workspace is kept. Use Archive to keep the conversation.",
    rename: "Rename the thread (:rename <title>, or in place without one)",
    tag: "Tag thread (:tag <tag>…)",
    tagDescription: "Adds tags to the selected thread. Find tagged threads with #tag in the search.",
    untag: "Remove tags from thread (:untag <tag>…)",
    untagDescription: "Removes tags from the selected thread.",
    approvals: "Show or set the thread's approval mode (:approvals [yolo|write|always-ask|always-ask-cached])",
    /** `:describe-command approvals` (UI-1050). */
    approvalsDescription:
      "Which tool calls of the selected thread ask you first: yolo runs every tool; write runs file edits and asks before the other tools that are not read-only (commands, MCP tools, …); always-ask asks before file edits too; always-ask-cached is always-ask whose question can also allow that tool for the rest of the session. Without a mode it says the current one.",
    stop: "Stop process",
    /** `:describe-command stop` (UI-524, UI-747): what Stop process ends, unlike Abort. */
    stopDescription:
      "Ends the thread's pi session, with its background commands and live voice; Restart starts it again. To stop only the running turn, use Abort (ctrl+c).",
    stopSpawned: "Stop process of the thread and of every thread it spawned",
    spawnedBy: "Show only the threads the selected one spawned (again: every thread)",
    restart: "Restart the thread's process",
    resume: "Resume the turn a daemon restart interrupted",
    /** `:describe-command resume` (UI-934). */
    resumeDescription:
      "Starts the selected thread's agent and tells it that its previous turn was interrupted by a daemon restart, so it checks what was in progress and continues. Offered while the thread's last turn is marked interrupted; any message you send clears the mark too.",
    fork: "Fork a new thread from the selected message (transcript) or entry (session tree)",
    /** `:describe-command fork` (UI-663). */
    forkDescription:
      "Makes a new thread in the same workspace holding the conversation up to the message, the message included; the thread you fork from is left as it is.",
    copy: "Copy the conversation as Markdown (the focused message only, in the transcript)",
    /** `:describe-command copy` (UI-790). */
    copyDescription:
      "Copies the selected thread's conversation to the clipboard as Markdown: messages under their author, tool calls as a line with their result, thinking left out, images as placeholders. With a message of the transcript focused (j and k move between them), only that message.",
    servers: "Switch server",
    serversDescription: "Switch between two open servers, add a server or manage the current connection.",
    openWindow: "Open the thread in a new window",
    /** `:describe-command openwindow` (UI-2114). */
    openWindowDescription:
      "Opens the selected thread in a window of its own, beside this one: a browser tab, a desktop window, or on an iPad another window of the app.",
    export: "Export the conversation as a Markdown file",
    /** `:describe-command export` (UI-791). */
    exportDescription:
      "Saves the selected thread's conversation as a Markdown file, the same text :copy copies: the browser downloads it, the desktop window saves it in your Downloads folder.",
    compact: "Compact the context (:compact [focus of the summary])",
    /** `:describe-command compact` (UI-910). */
    compactDescription:
      "Has pi summarize the selected thread's conversation so far and continue from the summary, freeing context. Words after :compact tell the summary what to focus on. Refused while the thread works; the transcript shows the compaction as a notice.",
    nextAttention: "Next thread needing attention",
    nextThread: "Next thread",
    prevThread: "Previous thread",
    firstThread: "First thread",
    lastThread: "Last thread",
    halfThreadsDown: "Half a page of threads down",
    halfThreadsUp: "Half a page of threads up",
    /** View mode (UI-095). */
    focusView: "Focus the view where it was last (View mode: the keys go to its widget)",
    leaveView: "Leave the view (Threads mode: the keys switch threads)",
    paneLeft: "Focus the pane on the left",
    paneDown: "Focus the pane below",
    paneUp: "Focus the pane above",
    paneRight: "Focus the pane on the right",
    nextTab: "Next tab of the focused tabs",
    prevTab: "Previous tab of the focused tabs",
    /** The job commands (UI-745). */
    jobRun: "Run a job of the current workspace (:job-run <name>)",
    jobKill: "Stop the running run of a job of the current workspace (:job-kill <name>)",
    jobEnable: "Enable a job of the current workspace until the daemon restarts (:job-enable <name>)",
    jobDisable: "Disable a job of the current workspace until the daemon restarts (:job-disable <name>)",
    jobList: "Show the jobs of the current workspace (omfp:jobs)",
    theme:
      "Colour scheme (system, light, dark) and theme (synth, catppuccin, gruvbox, …; matugen: the user theme file, Synth without one); the theme lasts until the daemon restarts",
    density: "Density (compact, normal), until the daemon restarts",
    set: "Change a setting until the daemon restarts (:set key=value; to keep it, declare it with ctx.settings in init.ts)",
    cmdline: "Open the command line",
    search: "Search the current conversation",
    pickThread: "Pick a thread (live preview; Escape restores the original)",
    backlog: "Show chats falling behind / queued",
    backlogDescription:
      "Lists every chat with queued messages, ranking chats that process messages slower than they get enqueued first.",
    deleteFocused: "Delete the focused thread or workspace, else the selected thread",
    toggleSection: "Collapse or expand the focused workspace, else the selected thread's",
    moveUp: "Move the focused thread or workspace up, else the selected thread",
    moveDown: "Move the focused thread or workspace down, else the selected thread",
    moveToPrevWorkspace: "Move the focused (else the selected) thread to the end of the previous workspace",
    moveToNextWorkspace: "Move the focused (else the selected) thread to the start of the next workspace",
    view: "Switch view (:view <id>)",
    resetViews: "Drop the live changes to the workspace's views, back to the declared ones, after a confirmation",
    restoreTabs: "Show again the tabs this window closed in the current view",
    nextView: "Next view",
    prevView: "Previous view",
    pickView: "Pick a view (Space v; fuzzy search, 1–9 or arrows and Enter)",
    viewApp: "Open the view as an app of its own, which the browser can install (:app)",
    viewAppFull:
      "Open omfp as an app opening on a new thread in this view, which the browser can install; threads and views stay (:app-full)",
    push: "Push notifications to this browser while no omfp window has the focus (:push [on|off])",
    widget:
      "Add a widget to the view or copy one into the workspace (:widget add <reference>, :widget copy <reference> [<name>])",
    open: "Open a file (:open <path>[:<line>]), or the focused path (:open)",
    /** `menu.open` (UI-317). */
    menu: "Open the context menu of the focused message, file or thread",
    copyPath: "Copy a file's path (:copy-path <path>), or the focused path",
    pickFile: "Pick a workspace file",
    next: "Next item of the focused widget",
    prev: "Previous item of the focused widget",
    top: "First item of the focused widget",
    bottom: "Last item of the focused widget",
    halfDown: "Half a page down in the focused widget",
    halfUp: "Half a page up in the focused widget",
    help: "Show every key and command (this help)",
    toggleThreads: "Focus threads (wide); show or hide threads (narrow)",
    /** `threads.collapse` (UI-985). */
    collapseThreads: "Hide or show the left column",
    /** `side.toggle` (UI-1985). */
    toggleSide: "Hide or show the side panel",
    login: "Log in to a Pi provider (:login [<provider>])",
    logout: "Log out of a Pi provider (:logout <provider>)",
    messages: "Show the notices and toasts that went by (newest first)",
    /** `:model` (UI-980). */
    pickModel: "Pick the thread's model (opens the header's model list)",
  },
  /** What the chat shows of the agent's work (UI-2132, UI-2133). */
  io: {
    show: "Show I/O",
    hide: "Hide I/O",
    description:
      "Show what every tool was given and returned, and the thinking, in place of the squares (:io [on|off])",
    thinking: "Open Thinking beside the chat",
    thinkingDescription: "A tab with the whole conversation: every tool's input and output, and the thinking",
  },
  /** Zen mode (UI-1986). */
  zen: {
    enter: "Enter Zen mode",
    exit: "Exit Zen mode",
    description: "Hide surrounding chrome so only the conversation fills the window (:zen [on|off])",
    openCommands: "Open commands",
    hintDesktop: (key: string) => `Zen is on. ${key} or Space Z to move around or leave.`,
    hintTouch: "Zen is on. Swipe sideways or tap ⋯ to move around or leave.",
  },
  /** The help panel (UI-198): the effective keymap by mode and the `:` commands. */
  help: {
    /** The title on the box's top border. */
    title: "help",
    label: "Keys and commands",
    filter: "Filter keys and commands",
    filterPlaceholder: "Filter by key or description",
    noMatch: "No key or command matches",
    close: "close",
    sections: {
      normal: "threads · view",
      threads: "threads",
      view: "view",
      insert: "insert · composer",
      transcript: "transcript",
      cmdline: "command line",
      editor: "file editor · vim",
      commands: "commands",
    },
    /** Keys a widget handles itself, outside the keymap. */
    keys: {
      send: "Send the message (steers the running turn while the agent works)",
      queue: "Queue the message as a follow-up while the agent works",
      newline: "New line",
      complete: "Complete the / command or @ file; else accept the word completion, then a space",
      acceptWord: "Accept the word completion",
      pasteRaw: "Paste a large text as it is, not as a chip",
      history: "Previous / next sent prompt (caret on the first / last line)",
      page: "Scroll a page up or down (the focus follows when its message leaves the view)",
      ends: "Scroll to the top or the bottom",
      cmdComplete: "Complete the command or its argument",
      cmdMove: "Move through the completions",
      cmdRun: "Run the line (or the highlighted completion)",
      cmdCancel: "Close the line",
      vimEsc: "Back to vim's normal mode; in normal mode with nothing pending, leave the editor",
      vimSave: "Save the file",
      vimQuit: "Back to read-only (refused while there are unsaved changes)",
      vimDrop: "Drop the changes and reload the file",
    },
    editorNote: "While the file editor has the focus, vim's own keys apply; the app keymap leaves them alone.",
  },
  overlayHistory: {
    title: "Workspace changes",
    older: "Older",
    newer: "Newer",
    back: "Back to list",
    pinned: "Pinned",
    replaces: "Replaces",
    saved: "Change saved",
    actor: {
      window: "Window or CLI",
      agent: "Agent",
      workspace: "Workspace",
      user: "User module",
      legacy: "Earlier version",
      seed: "Starting point",
    },
    current: "Current JSON",
    repository: "Local Git copy",
    location: "Under this daemon’s data folder",
    diverged:
      "The Git copy has different changes. OMFP has kept both histories. Back up the copy and move it aside, then refresh to rebuild it.",
    pending:
      "The Git copy is behind. The workspace has your saved changes. Check the data folder and Git, then refresh.",
    undo: "Step back",
    preview: "Preview",
    review: "Review change",
    apply: "Apply change",
    cancel: "Cancel",
    added: "Added",
    removed: "Removed",
    edited: "Changed",
    action: "Command",
    panel: "Panel",
    before: "Before",
    after: "After",
    edit: "Edit JSON",
    layer: "Workspace layer",
    instructions:
      "Add commands or panels by ID. Reusing an ID replaces the whole item. Omitted items stay. Name removals in removeActions or removePanels. Keep secrets out of history.",
    example: '{"version":1,"panels":[{"id":"checks","title":"Checks","rows":[{"label":"Build","value":"Ready"}]}]}',
    invalid:
      "This layer is invalid. Nothing changed. Use version 1 with named commands, panels or removals. Check for duplicate IDs and extra fields.",
    stale:
      "The workspace changed or this edit conflicts with a later one. Nothing changed. Refresh and review the current items.",
    retry: "Refresh",
    loadError: "Couldn’t read these changes. Check the workspace connection and refresh.",
    previewError:
      "Preview failed. Nothing changed. Check the selected revision, item IDs and shortcuts, then try again.",
    failed: "Couldn’t confirm the save. Refresh the history to check whether it went through before trying again.",
    loading: "Reading changes…",
    noUndo: "This is the starting point for this workspace.",
    noDiff: "No item values changed in this revision.",
    details: "Revision details",
    more: "Show JSON",
    summary: "Summary",
    commandCount: (n: number) => (n === 1 ? "1 command" : `${n} commands`),
    panelCount: (n: number) => (n === 1 ? "1 panel" : `${n} panels`),
  },
  palette: {
    title: "Command palette",
    access: "Review access · Full YOLO or Supervised",
    theme: "Change colour scheme or theme",
    activeChats: "Threads",
    pastChats: "Archived threads",
    taggedChats: "Tagged threads",
    changed: "Shortcuts changed. Select a result again.",
    button: "Commands",
    search: "Search commands, workspaces, threads and views",
    placeholder: "Search commands, workspaces, threads and views…",
    phonePlaceholder: "Search…",
    clear: "Clear search",
    shelves: {
      all: "All",
      commands: "Commands",
      threads: "Threads",
      workspaces: "Workspaces",
      views: "Views",
      archive: "Archive",
    },
    workspaceLatest: (title: string) => `Workspace · ${title}`,
    workspaceEmpty: "Workspace · New chat",
    previous: "Back to commands",
    pinned: "Pinned",
    recent: "Recently used",
    suggested: "Quick actions",
    matches: "Matches",
    chats: "Recent threads",
    shortcuts: "Customize",
    customize: "Customize palette and shortcuts",
    undo: "Undo last change",
    blocked: "Shortcut inactive",
    unavailable: "Command unavailable in this window",
    occupied: (by: string) => `In use by ${by}`,
    moved: "The command to replace is no longer on these keys.",
    ask: "Ask an agent with OMFP tools",
    example: "Pin Review swarms and bind Space z s to open swarms.",
    instructions:
      "Review the draft before sending. The agent can inspect this workspace with palette_list and save changes with palette_edit.",
    prompt: (request: string) =>
      `Please customize this workspace’s command palette and shortcuts.\n\n${request}\n\nUse OMFP’s palette_list to check commands and key conflicts, then palette_edit to save only this change. Check the active shortcuts with palette_list afterwards. Don’t replace another shortcut without asking.`,
    destination: "Draft destination",
    newChat: (profile: string) => `New chat · ${profile}`,
    thisChat: (profile: string) => `This chat · ${profile}`,
    native: "This chat has native tools only. Choose a new chat with OMFP tools.",
    noTools: "No profile here offers OMFP tools. Add a profile with OMFP tools to harnesses.json and reopen Customize.",
    request: "What should change?",
    review: "Review in chat",
    occupiedDraft: "That composer already has a draft. Your text is safe. Finish it or choose another destination.",
    changedDraft: "The destination changed. No draft was added. Check the connection and choose a current chat.",
    none: "No saved actions in this workspace.",
    old: "This window needs a workspace with palette support to save shortcuts. Search is still available.",
    damaged:
      "Saved shortcuts could not be read. They are inactive. Check the palette in this workspace before editing.",
    saveError: "Couldn’t confirm the change. Check the latest shortcuts in this workspace before trying again.",
    more: "Show more",
    empty: "No matches",
    try: "Try a command name, shortcut or phrase.",
    tryTag: "No thread has this tag. Tag the open thread with the command Tag thread.",
    move: "Move",
    choose: "Open",
    close: "Close palette",
    conversation: "Searching conversations…",
    conversationError: "Conversation search is unavailable. Try again or search thread titles.",
    resultCount: (count: number) => (count === 1 ? "1 match" : `${count} matches`),
    standalone: "This view",
    displayKey: (key: string) => `Open command palette (${key})`,
    hotkeys: "Use > for commands, @ for threads or #tag for tagged threads.",
    missing: "That command is no longer available here. Open the palette again to see what’s available.",
  },
  /** The phone's commands sheet (UI-460..UI-464). */
  commandsSheet: {
    /** The area bar's button and the sheet's title. */
    title: "Commands",
    close: "Close",
    search: "Search commands",
    placeholder: "Search",
    noMatch: "No command matches",
    /** The headings of the which-key groups (UI-326) on the sheet. */
    groups: {
      threads: "Threads",
      views: "Views",
      workspace: "Workspace",
      files: "Files",
      help: "Help",
      navigation: "Move",
      commands: "Settings and command line",
      pi: "pi's commands",
      other: "Other",
    },
  },
} as const;
