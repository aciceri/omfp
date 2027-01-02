/** Texts of the conversation widgets, including composer receipts (UI-1968, UI-1727, UI-1975). */

/** What a bounded body or list counts, singular and plural (UI-935). */
export type Noun = readonly [one: string, many: string];

export const chat = {
  noThread: "Select a thread, or create one.",
  loading: "Loading the thread…",
  transcript: "Transcript",
  search: "Search conversation",
  closeSearch: "Close search",
  /** The button bringing a transcript scrolled up back to its end (UI-044). */
  jumpToBottom: "Jump to the latest message",
  /** Day separators in the transcript (UI-750). */
  today: "Today",
  yesterday: "Yesterday",
  roleUser: "You",
  roleAssistant: "Assistant",
  steeringMark: "steering",
  /** Under a reply the user aborted (pi's `aborted` stop), in place of an error. */
  interruptedReply: "Interrupted",
  /** Under a reply that overflowed the context window and that pi compacted and retried, in place of its error. */
  overflowRecovered: "The request exceeded the model's context window: compacted and retried",
  thinkingLive: "Thinking…",
  thought: "Thought",
  redactedThinking: "(redacted by the provider)",
  attachedImage: "Attached image",
  /** A message's image is a button opening it at full size (UI-476). */
  openAttachedImage: "Open the attached image",
  details: "Details",
  missingMessage: "missing",
  /** The conversation as Markdown, for `:copy` and `:export` (UI-792). */
  markdown: {
    tool: "Tool",
    error: "Error",
    image: (mime: string) => `[image: ${mime}]`,
    /** The exported file's name when the title has no letter or digit. */
    fileName: "conversation",
  },
  /** Label of omp's own bookkeeping records (device inventories, mount notices). */
  system: "system",
  records: {
    toolResult: "tool result",
    bashExecution: "bash",
    pythonExecution: "python",
    hookMessage: "hook",
    branchSummary: "branch summary",
    compactionSummary: "compaction summary",
    fileMention: "file mention",
  } as Readonly<Record<string, string>>,
  tool: {
    fallbackName: "tool",
    label: (name: string) => `Tool ${name}`,
    /** A run of consecutive reads shown as one card (UI-765): its label and the count in its head. */
    readGroup: (count: number) => `Read ${count} files`,
    readGroupFiles: (count: number) => `${count} files`,
    channels: { codex: "Codex", claude: "Claude Code", antigravity: "Antigravity", pi: "Pi" },
    calls: (count: number, source: string) => `${count} calls · ${source}`,
    result: "Result",
    status: {
      composing: "writing arguments",
      pending: "pending",
      running: "running",
      succeeded: "done",
      failed: "failed",
      interrupted: "interrupted",
    },
    image: "[image]",
    /** The alt text of a result's image (UI-472): `Image 1 of 2 from read /w/plot.png`. */
    resultImage: (tool: string, subject: string, index: number, count: number) =>
      `${count === 1 ? "Image" : `Image ${index} of ${count}`} from ${subject === "" ? tool : `${tool} ${subject}`}`,
    /** The thumbnails' list (UI-473). */
    resultImages: (tool: string) => `Images from ${tool}`,
    /** A thumbnail's button opens the full view (UI-474). */
    openImage: (alt: string) => `Open ${alt.charAt(0).toLowerCase()}${alt.slice(1)}`,
    /** `read` lines returned: `1–9 of 9`. */
    lines: (first: number, last: number, total: number) => `${first}–${last} of ${total}`,
    fetchFailed: "The URL could not be fetched.",
    exitCode: (code: number) => `exit ${code}`,
    /** The mark of a `bash` call that became a background command (UI-270, UI-747), by its state. */
    background: {
      running: "background",
      completed: "background · done",
      failed: "background · failed",
      cancelled: "background · cancelled",
    },
    backgroundCommand: (id: string) => `Background command ${id}`,
    cwd: (cwd: string) => `in ${cwd}`,
    output: "Output",
    noOutput: "No output",
    argumentsUnavailable: "Arguments weren’t recorded for this native tool.",
    activityTools: (total: number, failed: number) =>
      failed === 0
        ? total === 1
          ? "1 completed tool"
          : `${total} completed tools`
        : failed === total
          ? total === 1
            ? "1 failed tool"
            : `${total} failed tools`
          : `${total} tools, ${failed} failed`,
    /** A strip of all the work between two things the agent says (UI-2130): `12 steps, 1 failed, 1 running`. */
    steps: (total: number, failed: number, running: number) =>
      [
        total === 1 ? "1 step" : `${total} steps`,
        ...(failed === 0 ? [] : [`${failed} failed`]),
        ...(running === 0 ? [] : [`${running} running`]),
      ].join(", "),
    /** A mark's name (UI-1991): what it is, how it went and where it stands. */
    mark: (facts: readonly string[], at: number, count: number) => [...facts, `${at} of ${count}`].join(" · "),
    markOutcome: {
      completed: "completed",
      failed: "failed",
      interrupted: "interrupted",
      running: "running",
    },
    noDuration: "Duration unavailable",
    /** The calls a tool made itself (a `codemode` script's, UI-1162): the list's rule and its accessible name. */
    nestedCalls: (count: number) => (count === 1 ? "1 tool call" : `${count} tool calls`),
    error: "Error",
    edit: "Edit",
    content: "Content",
    directory: "Directory listing",
    in: (scope: string) => `in ${scope}`,
    truncated: "Results were cut.",
    /**
     * A long body's or list's preview expander (`… 3 more files`), what a live window or an output's preview leaves
     * above (`… 3 earlier lines`), and what the expanded body's control says (UI-935), each counting a `nouns` entry.
     */
    more: (count: number, [one, many]: Noun) => `… ${count} more ${count === 1 ? one : many}`,
    earlier: (count: number, [one, many]: Noun) => `… ${count} earlier ${count === 1 ? one : many}`,
    fewer: ([, many]: Noun) => `Show fewer ${many}`,
    nouns: {
      line: ["line", "lines"],
      file: ["file", "files"],
      match: ["match", "matches"],
      link: ["link", "links"],
      question: ["question", "questions"],
      agent: ["subagent", "subagents"],
      task: ["task", "tasks"],
    } satisfies Readonly<Record<string, Noun>>,
    /** The accessible name of a long body's window or expanded body, which takes the focus to scroll (UI-935). */
    bodyLabel: "Card content",
    noMatch: "No match",
    todoStatus: {
      pending: "pending",
      in_progress: "in progress",
      completed: "done",
    } as Readonly<Record<string, string>>,
    noAnswer: "no answer",
    noLinks: "No results",
    tools: (count: number) => `${count} ${count === 1 ? "tool call" : "tool calls"}`,
    /** A `task`'s subagent's model requests against its budget (UI-1077). */
    budget: (requests: number, budget: number) => `${requests}/${budget} requests`,
    /** A `task`'s subagent's thinking level (UI-1077). */
    effort: (effort: string) => `effort ${effort}`,
    /** A `task`'s subagent opens its child thread (UI-1066). */
    openThread: (name: string) => `Open the thread of subagent ${name}`,
    context: "Context",
    failed: "The call failed.",
    /** An `ast_edit` with several rewrites: the first one's pattern and how many more (UI-917). */
    morePatterns: (first: string, more: number) => `${first} (+${more} more)`,
    /** A staged `ast_edit` (UI-917). */
    preview: "Preview: not applied until the agent resolves it",
    discarded: "Discarded",
    /** The subject of an `omfp_card` call without a title nor a widget reference (UI-920). */
    card: "card",
    /** The Cancel of a waiting card, outside its widget (UI-922). */
    cancelCard: "Cancel",
    cancelCardLabel: (title: string) => `Cancel the card ${title}`,
  },
  duration: {
    ms: (ms: number) => `${ms.toFixed(0)} ms`,
    seconds: (seconds: number) => `${seconds.toFixed(1)} s`,
    minutes: (minutes: number, seconds: number) => `${minutes.toFixed(0)} min ${seconds.toFixed(0)} s`,
  },
  notice: {
    /** A compaction under way, by why it started (UI-1244). */
    compacting: {
      manual: "Compacting context…",
      threshold: "Compacting context…",
      overflow: "Context overflowed, compacting…",
    },
    compactionFailed: (error: string) => `Compaction failed: ${error}`,
    /** pi refused a compaction with nothing to do (UI-1245). */
    compactionSkipped: (reason: string) => `Compaction skipped: ${reason}`,
    compactionAborted: "Compaction aborted",
    /**
     * A compaction done, with the context's size before and, when pi estimated it, after (compact numbers, an estimate
     * marked by {@link estimated}).
     */
    compacted: (before?: string, after?: string) =>
      before === undefined
        ? "Context compacted"
        : after === undefined
          ? `Context compacted (from ${before} tokens)`
          : `Context compacted (${before} → ${after} tokens)`,
    /** pi's estimate of a number of tokens (it counts four characters a token), not the provider's count. */
    estimated: (count: string) => `~${count}`,
    /** The disclosure of a compaction's summary. */
    compactionSummary: "Summary",
    /** A transient provider error pi retries (UI-1075). */
    retrying: (seconds: number, attempt: number, max: number, error: string) =>
      `Provider error, retrying in ${Number(seconds.toFixed(1))}s (attempt ${attempt}/${max}): ${error}`,
    retrySucceeded: (attempt: number) =>
      `Provider error, recovered after ${attempt} ${attempt === 1 ? "retry" : "retries"}`,
    retryFailed: (attempt: number, error: string) =>
      `Provider error, gave up after ${attempt} ${attempt === 1 ? "retry" : "retries"}: ${error}`,
    unknownError: "unknown error",
    extensionError: (path: string, event: string, error: string) => `Extension ${path} failed on ${event}: ${error}`,
    unrecognizedOf: (kind: string) => `Unrecognized ${kind} event`,
    unrecognized: "Unrecognized event",
    /** An `open_url` request without instructions (UI-345). */
    openUrl: "The agent asks to open this page in a browser",
    /** The command-output card (UI-345) and its opened URLs (UI-347). */
    commandOutput: "Command output",
    openedUrl: "Opened in the browser",
    openUrlAction: "Open",
    copyUrlAction: "Copy",
    openUrlLabel: (url: string) => `Open ${url} in this browser`,
    copyUrlLabel: (url: string) => `Copy ${url}`,
    copied: "Copied the URL",
    loopbackNote:
      "OAuth sign-ins send the browser back to a loopback address (localhost) on the daemon's host: if the daemon " +
      "runs on another machine, finish the last step in a browser on that machine.",
    /** UI-347 when a URL's sign-in returns to a loopback listener: pi's sign-in prompt takes its address. */
    pasteNote:
      "OAuth sign-ins send the browser back to a loopback address (localhost) on the daemon's host: if the daemon " +
      "runs on another machine, that last page fails to load. Paste its address where pi asks for it.",
  },
  composer: {
    label: "Message",
    /** A read-only child's note in place of the composer, before its parent (UI-1752). */
    readOnly: "You can’t send prompts here. The agent may still edit files.",
    startedBy: "Started by",
    stopReadOnly: "Stop",
    switching: "Switching model…",
    reading: "Attaching files…",
    checkThreads: "This may have been sent. Check your threads.",
    accepted: "This was accepted. Check your threads before sending again.",
    checkThread: "This may have been sent. Check this thread.",
    unavailable: "Send unavailable. Your draft is here.",
    sending: (count: number) => (count === 1 ? "Sending…" : `Sending ${count} messages…`),
    sent: (count: number) => (count === 1 ? "Sent" : `${count} messages sent`),
    placeholderIdle: "Message (/ for commands)",
    placeholderBusy: "Steer the agent (ctrl+enter queues, ctrl+c interrupts)",
    /** A touch screen has none of those keys (UI-1273). */
    placeholderBusyTouch: "Steer the agent, or queue a follow-up",
    next: "Queue next",
    nextShort: "Next",
    send: { prompt: "Send", "follow-up": "Queue follow-up", steer: "Steer now" },
    /** The send buttons' short labels on a touch screen (UI-1273) and in a tight composer (UI-481), all on one row. */
    sendShort: { prompt: "Send", "follow-up": "Queue", steer: "Steer" },
    abort: "Abort",
    activity: {
      thinking: "Thinking…",
      working: "Working…",
      tool: (name: string) => `Running ${name}`,
      running: "Agent working",
      /** A question (an approval, `ask`, …) waits for the user (UI-1051), as the header's state says. */
      awaiting: "Awaiting input",
    },
    /** Composer bar hints after their key chips (UI-148, UI-172). */
    hint: { newline: "newline", leave: "view", interrupt: "interrupt", restore: "restore Ctrl-C draft" },
    attachFiles: "Attach files",
    attachTypes: "Images are shown to the agent. Other files are uploaded for it to open.",
    unreadableAttachment: (name: string) => `Could not read “${name}”.`,
    failedAttachment: (name: string, why: string) => `Could not attach “${name}”: ${why}`,
    /** Why an upload failed, after {@link failedAttachment}'s colon (UI-2092). */
    upload: {
      offline: "omfp is not connected.",
      interrupted: "the upload was interrupted. Folders cannot be attached; zip them first.",
      outdated: "restart omfp to finish its update, then try again.",
      refused: (status: number) => `the daemon refused it (${status}).`,
    },
    /** The line of a message naming an attached file, read by the agent (UI-2092). */
    attachedFile: (path: string) => `Attached file: ${path}`,
    shellFiles: "A !command takes no files. Remove them, or ask the agent instead.",
    attachments: "Attachments",
    attachment: (index: number) => `Attached image ${index}`,
    removeAttachment: (index: number) => `Remove image ${index}`,
    removeFile: (name: string) => `Remove ${name}`,
    /** Large pastes kept as chips (UI-357..UI-360). */
    pastes: "Pasted texts",
    /** A chip's label: `Pasted text #1 · 120 lines`, or the characters for a text of one line. */
    paste: (id: number, lines: number, chars: number) =>
      `Pasted text #${id} · ${lines > 1 ? `${lines} lines` : `${chars} chars`}`,
    pasteText: (id: number) => `Text of pasted text #${id}`,
    removePaste: (id: number) => `Remove pasted text #${id}`,
    pasted: (id: number, lines: number, rawKey: string) =>
      `Pasted ${lines} ${lines === 1 ? "line" : "lines"} as pasted text #${id}; ${rawKey} pastes it raw`,
    pasteRemoved: (id: number) => `Removed pasted text #${id}`,
    /** The button of an empty box on a touch screen (UI-2199). */
    pasteNow: "Paste",
    pasteNothing: "Nothing to paste. Copy some text or a picture first.",
    pasteFailed: (why: string) =>
      `Nothing was pasted. Tap the message box, hold it and choose Paste instead. The browser said: ${why}`,
    commands: "Commands",
    /** The menu of `@` file completions (UI-732). */
    files: "Files",
    focus: "Focus the composer",
    leave: "Leave the composer",
    sendCommand: "Send message (steer while busy)",
    queueCommand: "Queue a follow-up while busy (send while idle)",
    newlineCommand: "Insert a new line",
    abortCommand: "Interrupt the agent",
    interruptCommand: "Clear the draft, or abort when it is empty (Ctrl-C)",
    restoreCommand: "Restore this thread's last Ctrl-C-cleared draft, including images and pastes (normal-mode u)",
    /** A message `thread.prompt` refused, back in the draft (UI-1080). */
    notSent: (error: string) => `Message not sent: ${error}`,
    maybeSent: (error: string) => `Message may have been sent: ${error}. Look at the thread before you send it again.`,
    /** The readline keys' command titles (UI-760). */
    lineKeys: {
      "composer.lineStart": "Move to the start of the line",
      "composer.lineEnd": "Move to the end of the line",
      "composer.charBack": "Move back one character",
      "composer.charForward": "Move forward one character",
      "composer.wordBack": "Move back one word",
      "composer.wordForward": "Move forward one word",
      "composer.linePrev": "Move to the previous line, or the previous prompt on the first line",
      "composer.lineNext": "Move to the next line, or the next prompt on the last line",
      "composer.deleteForward": "Delete the character after the caret",
      "composer.deleteBack": "Delete the character before the caret",
      "composer.killLineEnd": "Kill to the end of the line",
      "composer.killLineStart": "Kill to the start of the line",
      "composer.killWordBack": "Kill the previous word",
      "composer.killWordForward": "Kill the next word",
      "composer.yank": "Yank the last killed text",
      "composer.transpose": "Swap the characters around the caret",
      "composer.selectAll": "Select the whole draft",
    },
    /** After the `ctrl+c` key chip. */
    interruptHint: "again to abort",
    /** `/` commands of a pi thread (UI-975..UI-980). */
    slash: {
      /** A routed builtin's description in the suggestions, by pi's name (UI-976, UI-978). */
      routed: {
        login: "Log in to a Pi provider (:login)",
        logout: "Log out of a Pi provider (:logout)",
        model: "Pick the thread's model in the header (:model)",
        compact: "Compact the conversation (:compact), focused on what follows",
        fork: "Fork this conversation into a new thread",
        copy: "Copy the conversation as Markdown (:copy)",
        export: "Export the conversation as a Markdown file (:export)",
        name: "Rename the thread (:rename), to what follows",
        new: "New thread in the current workspace (:new)",
        hotkeys: "Show every key and command (:help)",
        resume: "Pick another thread (:threads)",
      } as Readonly<Record<string, string>>,
      /** The argument hints of the routed builtins. */
      routedHints: { login: "[<provider>]", logout: "[<provider>]", name: "[<title>]" } as Readonly<
        Record<string, string>
      >,
      tuiOnly: "Needs pi's terminal UI",
      /** The omfp way, after `tuiOnly`, by pi's name. */
      hints: {
        tree: "omfp:tree navigates the session tree",
        thinking: "the header's menu sets the thinking level",
        clone: "omfp:tree forks from any message",
        quit: ":stop stops the thread",
      } as Readonly<Record<string, string>>,
      refused: (name: string, reason: string) => `/${name} was not sent: ${reason}`,
      noArguments: (name: string) => `/${name} was not sent: omfp runs it without arguments`,
      /** A routed command whose window command nothing registered or enabled (no header in the view). */
      unavailable: (name: string) => `/${name}: nothing in this window runs it now`,
      /** pi refused a `/` prompt (UI-1080). */
      failed: (name: string, error: string) => `/${name} failed: ${error}`,
      /** The `:` line's title of an announced command without a description (UI-1083). */
      lineTitle: (name: string) => `pi's /${name}`,
      /** `:describe-command` of an announced command (UI-1083, UI-1084). */
      lineDescription: (name: string) =>
        `A command pi announces for this thread: puts /${name} at the start of the composer, before what you typed, without sending it.`,
    },
  },
  queue: {
    label: "Queued messages",
    kind: { steering: "steer", "follow-up": "follow-up" },
    remove: "Remove",
    promote: "Steer now",
    count: (count: number) => `${count} queued`,
    lagging: "falling behind",
    pace: (enqueued: number, processed: number) => `${enqueued} in / ${processed} out`,
    oldest: (age: string) => `oldest ${age}`,
    collapse: "Hide",
    expand: "Show",
    toggleLabel: (collapsed: boolean, count: number) =>
      collapsed ? `Show ${count} queued messages` : `Hide ${count} queued messages`,
    editing: (message: string) => `Editing \u201c${message}\u201d`,
    gone: (message: string) => `\u201c${message}\u201d is no longer queued`,
  },
  nav: {
    next: "Next message (a long one scrolls down to its end first)",
    prev: "Previous message (a long one scrolls up to its top first)",
    top: "First message",
    bottom: "Last message",
    halfDown: "Scroll half a page down",
    halfUp: "Scroll half a page up",
  },
  /** A turn a daemon restart interrupted (UI-932, UI-933). */
  interrupted: {
    text: (when: string) => `The agent's last turn was interrupted when the daemon restarted (${when}).`,
    resume: "Resume",
    resumeHint:
      "Starts the thread's agent and tells it its previous turn was interrupted, to check what was in progress and continue",
  },
  interactions: {
    label: "Requests",
    dismiss: "Dismiss",
    yes: "Yes",
    no: "No",
    submit: "Submit",
    sendAnswers: "Send answers",
    otherAnswer: "Other answer",
    otherAnswerTo: (question: string) => `Other answer to ${question}`,
    ruleMulti: " (any number)",
    ruleSingle: " (one)",
    recommended: "recommended",
    answerRequired: (question: string) => `Answer \u201c${question}\u201d`,
    answeredElsewhere: (client: string) => `Answered elsewhere by ${client}`,
    closedByAgent: "Closed by the agent (timed out or cancelled)",
    timeLeft: "Time left",
    dismissClosed: "Dismiss",
  },
  /** omp's HTML `form` (UI-074); the field rules' messages are omp's own. */
  form: {
    title: "Form",
    other: "Other",
    otherAnswerTo: (question: string) => `Other answer to ${question}`,
    otherPlaceholder: "Your own answer",
    /** A picture the card does not load (a local path, a `file:` URL), named by its alt text or path. */
    image: (name: string) => `Image: ${name}`,
    required: "Required",
    selectAtLeastOne: "Select at least one",
    enterNumber: "Enter a number",
    atLeast: (min: number) => `Must be at least ${min}`,
    atMost: (max: number) => `Must be at most ${max}`,
    minLength: (length: number) => `Needs at least ${length} characters`,
    maxLength: (length: number) => `At most ${length} characters`,
    email: "Enter an email address",
    url: "Enter a full URL",
    pattern: (pattern: string) => `Must match ${pattern}`,
    wantsOne: "Takes one answer",
    wantsList: "Takes a list of answers",
    wantsText: "Takes text",
    wantsNumber: "Takes a number",
    unavailable: (value: string) => `\u201c${value}\u201d is not available`,
    unexpected: (value: string) => `\u201c${value}\u201d is not an answer this question takes`,
    unknownField: "Not a field of this form",
    wantsYesNo: "Takes yes or no",
    fixErrors: "Fix the answers marked above",
    /** The cards of a `<booldeck>` (UI-075). */
    deck: {
      label: "Cards",
      progress: (card: number, cards: number) => `${card} of ${cards}`,
      skip: "Skip",
      undo: "Undo",
      done: "That\u2019s every card",
      tally: (count: number, label: string) => `${count} ${label}`,
      skipped: "skipped",
    },
  },
  announce: {
    working: "Agent working",
    settled: "Agent finished",
    request: (title: string) => `Request: ${title}`,
    aborted: "Turn aborted",
    abortFailed: "Abort failed",
    draftCleared: "Draft cleared",
    queued: "Message queued",
  },
} as const;
