/**
 * The transcript as a flat list of items (messages, inline notices, the streaming reply) and the display blocks of
 * each message. Items only hold indices into the thread state, so building the list stays cheap for long transcripts
 * and the virtualized list (UI-042) renders the visible ones only.
 *
 * Streaming must not cost in proportion to the transcript (UI-191): the reducer shares every unchanged part of the
 * state, and this module keeps what it derives from those parts by identity — the item list per transcript, the
 * lookups of tool calls and results per transcript, each message's view while its tool runs and results stay the
 * same, each content block's display block. A delta then yields the same item list and the same row content for
 * every finished message, so their (memoized) rows do not render again; only the streaming reply's row does.
 * The row index and cards share a test for OMFP calls and status-only native activity (UI-1796, UI-1989).
 *
 * The rows come in two details (UI-2130): each item says which one it belongs to, and each keeps its own derived parts.
 */

import type {
  AgentMessage,
  AssistantContent,
  AssistantMessage,
  ImageContent,
  Notice,
  ThreadState,
  ToolResultMessage,
  ToolRun,
  TranscriptEntry,
  UserContent,
} from "@omfp/core";
import { isObject } from "../sdk/json.ts";
import { strings } from "../strings/index.ts";
import { type NoticeRow, noticeRow } from "./notice.ts";
import { restoredRun } from "./restored.ts";
import { type SystemRow, systemMessage } from "./system.ts";
import { type CardStatus, type NestedRuns, oneLine, prettyJson, type ToolCard, type Turn, toolCard } from "./tool.ts";
import { imageSource } from "./tool-view.ts";

/**
 * How much of the agent's work the rows show (UI-2130): `full` gives each call its card and each thinking block a row of
 * its own; `squares` gathers them all in strips between what the agent says.
 */
export type Detail = "full" | "squares";

/**
 * What an item renders: `state.transcript[index]`, `state.notices[index]` or `state.streaming`. A turn runs from a
 * user's message to the next (a steer or follow-up starts one too): an assistant message after the turn's first
 * `continues` it, shown under the first one's name line without its own (UI-470). A message sent on another day than
 * the message shown before it carries a `day` mark, shown as a day separator above it (UI-750). Reads, completed
 * OMFP calls and strips of squares can span messages in a turn (UI-765, UI-1796, UI-2130). `joined` are those messages' indexes,
 * and `live` says the reply being streamed joins it as well (it then has no item of its own).
 */
export type ItemKind =
  | {
      readonly type: "message";
      readonly index: number;
      readonly continues: boolean;
      readonly day: DayMark | undefined;
      readonly joined: readonly number[];
      readonly live: boolean;
    }
  | { readonly type: "notice"; readonly index: number }
  | { readonly type: "streaming"; readonly continues: boolean };

/**
 * A day separator before a message (UI-750): when the message was sent, and whether it is the transcript's first
 * message with a send time (its separator shows only when that day is not today).
 */
export interface DayMark {
  readonly at: number;
  readonly first: boolean;
}

/** One row of the transcript with a key that stays stable while the transcript grows. */
export interface Item {
  readonly key: string;
  readonly kind: ItemKind;
  readonly detail: Detail;
}

/** What one transcript array holds, looked up by tool call id: the calls it makes and the first result of each. */
interface TranscriptIndex {
  readonly called: ReadonlySet<string>;
  readonly results: ReadonlyMap<string, ToolResultMessage>;
}

const TRANSCRIPT_INDEXES = new WeakMap<readonly TranscriptEntry[], Derived<TranscriptIndex>>();

function transcriptIndex(transcript: readonly TranscriptEntry[]): TranscriptIndex {
  return derive(TRANSCRIPT_INDEXES, transcript, [], () => {
    const called = new Set<string>();
    const results = new Map<string, ToolResultMessage>();
    for (const { message } of transcript) {
      if (message.role === "assistant") {
        for (const block of message.content ?? []) {
          if (block.type === "toolCall" && block.id !== undefined) {
            called.add(block.id);
          }
        }
      } else if (
        message.role === "toolResult" &&
        message.toolCallId !== undefined &&
        !results.has(message.toolCallId)
      ) {
        results.set(message.toolCallId, message);
      }
    }
    return { called, results };
  });
}

const RUN_INDEXES = new WeakMap<readonly ToolRun[], Derived<ReadonlyMap<string, ToolRun>>>();

/** The first run of each tool call id. */
function runsById(tools: readonly ToolRun[]): ReadonlyMap<string, ToolRun> {
  return derive(RUN_INDEXES, tools, [], () => {
    const byId = new Map<string, ToolRun>();
    for (const run of tools) {
      if (!byId.has(run.tool_call_id)) {
        byId.set(run.tool_call_id, run);
      }
    }
    return byId;
  });
}

const NESTED_INDEXES = new WeakMap<readonly ToolRun[], Derived<NestedRuns>>();

/** The runs of the calls each tool call made itself (PRT-454), by that call's id, in call order. */
function nestedRuns(tools: readonly ToolRun[]): NestedRuns {
  return derive(NESTED_INDEXES, tools, [], () => {
    const byParent = new Map<string, ToolRun[]>();
    for (const run of tools) {
      const parent = run.parent_tool_call_id;
      if (parent === undefined) {
        continue;
      }
      const siblings = byParent.get(parent);
      if (siblings === undefined) {
        byParent.set(parent, [run]);
      } else {
        siblings.push(run);
      }
    }
    return byParent;
  });
}

const NO_RUNS: readonly ToolRun[] = [];

/**
 * The run and the result of the tool call `id`, and the runs of the calls it made; a background call of an earlier
 * process gets a rebuilt run (AGT-389).
 */
function callInputs(
  state: ThreadState,
  id: string,
): [ToolRun | undefined, ToolResultMessage | undefined, readonly ToolRun[]] {
  const run = runsById(state.tools).get(id) ?? restoredRun(state.transcript, id);
  return [run, transcriptIndex(state.transcript).results.get(id), nestedRuns(state.tools).get(id) ?? NO_RUNS];
}

/** The last item list built for a transcript array, with the notices and streaming flags it was built for. */
interface ItemList {
  readonly notices: readonly Notice[];
  readonly streaming: boolean;
  readonly liveJoins: boolean;
  readonly items: readonly Item[];
}

/** The `joined` of a message whose reads do not run on. */
const NOT_JOINED: readonly number[] = [];

/** A `read` of a file or a folder, which a read group takes (UI-765); a URL's read is a fetch, shown on its own. */
function readsFile(block: AssistantContent): boolean {
  if (block.type !== "toolCall" || block.name !== "read") {
    return false;
  }
  const path = block.arguments?.path;
  return typeof path !== "string" || !/^https?:\/\//i.test(path);
}

/** Text or thinking without a visible character: it shows nothing, so it does not end a run of reads. */
function blankContent(block: AssistantContent): boolean {
  return (
    (block.type === "text" && (block.text ?? "").trim() === "") ||
    (block.type === "thinking" && (block.thinking ?? "").trim() === "")
  );
}

/** Whether `message` shows nothing but reads of files (at least one), so they join the reads before it (UI-765). */
function onlyReads(message: AssistantMessage): boolean {
  const content = message.content ?? [];
  return (
    message.errorMessage === undefined &&
    content.some(readsFile) &&
    content.every((block) => readsFile(block) || blankContent(block))
  );
}

/** The tools whose cards talk to the user: a question with its answer (UI-071) and a card the agent shows (UI-922). */
const TO_USER: ReadonlySet<string | undefined> = new Set(["ask", "omfp_card"]);

/** A call or a thinking block, which a strip of squares takes (UI-2130). */
function isWork(block: AssistantContent): boolean {
  switch (block.type) {
    case "toolCall":
      return !TO_USER.has(block.name);
    case "thinking":
      return block.narration !== true;
    default:
      return block.type === "redactedThinking";
  }
}

/** Whether `message` says nothing, so its work joins the strip before it; true of a reply still without content. */
function onlyWork(message: AssistantMessage): boolean {
  return (
    message.errorMessage === undefined && (message.content ?? []).every((block) => isWork(block) || blankContent(block))
  );
}

/** Whether the last thing `message` shows passes `joins`, so that like things in the next messages continue it. */
function endsWith(message: AssistantMessage, joins: (block: AssistantContent) => boolean): boolean {
  const last = (message.content ?? []).findLast((block) => !blankContent(block));
  return message.errorMessage === undefined && last !== undefined && joins(last);
}

/** UI-1796. These names identify the recorded channel, not the action behind a native call. */
type Channel = "codex" | "claude" | "antigravity" | "pi";
type Receipt = Channel | "activity";

/** Native journals record a completion or bare failure marker, not the command's output. Live frames can carry more (UI-1989). */
function statusOnly(result: ToolResultMessage): boolean {
  const parts = result.content ?? [];
  if (result.details !== undefined || parts.length > 1) return false;
  const [part] = parts;
  if (part && part.type !== "text") return false;
  if (result.isError === true) return !part?.text || part.text === "failed";
  return part?.text === "completed" || (result.isError === false && !part?.text);
}

function receipt(name: string | undefined, result: ToolResultMessage | undefined, bare: boolean): Receipt | undefined {
  if (!result || result.toolName !== name || result.content?.some((part) => part.type === "image")) return;
  if (bare && name && /^(?:antigravity|codex|claude)\./.test(name) && statusOnly(result)) return "activity";
  if (result.isError) return;
  switch (name) {
    case "codex.omfp_catalog":
    case "codex.omfp_call":
      return "codex";
    case "claude.mcp__omfp__omfp_catalog":
    case "claude.mcp__omfp__omfp_call":
      return "claude";
    case "antigravity.omfp_catalog":
    case "antigravity.omfp_call":
      return "antigravity";
    case "palette_list":
    case "palette_edit":
    case "overlay_inspect":
    case "overlay_preview":
    case "overlay_edit":
      return "pi";
    default:
      return undefined;
  }
}

function canFoldReceipts(message: AssistantMessage): boolean {
  return message.errorMessage === undefined && message.stopReason !== "aborted" && message.stopReason !== "error";
}

/**
 * Whether `message` shows nothing at all: Claude Code sends each hidden thinking block as a message of its own, which
 * the daemon records without content. It takes no row, so it cannot part the calls around it (UI-1989).
 */
function showsNothing(message: AssistantMessage): boolean {
  return canFoldReceipts(message) && (message.content ?? []).every(blankContent);
}

/** Join only messages made entirely of completed calls. Visible text, including an approval, keeps its row.
 * The detailed card also checks the run when available. Computing the row index needs no live tool state. */
function receipts(message: AssistantMessage, results: TranscriptIndex["results"]): Receipt | undefined {
  if (!canFoldReceipts(message)) return;
  let source: Receipt | undefined;
  for (const block of message.content ?? []) {
    if (blankContent(block)) continue;
    if (block.type !== "toolCall" || !block.id) return;
    const next = receipt(
      block.name,
      results.get(block.id),
      block.arguments === undefined && block.partialArgs === undefined && block.intent === undefined,
    );
    if (!next || (source && source !== next)) return;
    source = next;
  }
  return source;
}

/**
 * Which notice each notice's row shows (UI-1244, UI-1075): an automatic operation's row, at its first notice, shows
 * how it goes on. A compaction's start shows its end once it came; a retry shows its latest attempt, then its outcome.
 * `null` for a notice an earlier one's row shows.
 */
function shownNotices(notices: readonly Notice[]): (number | null)[] {
  const shown: (number | null)[] = notices.map((_, index) => index);
  for (const [start, { frame }] of notices.entries()) {
    if (shown[start] === null || (frame.type !== "compaction_start" && frame.type !== "auto_retry_start")) {
      continue;
    }
    const retry = frame.type === "auto_retry_start";
    for (let next = start + 1; next < notices.length; next++) {
      const type = notices[next]?.frame.type;
      const ends = type === (retry ? "auto_retry_end" : "compaction_end");
      if (!ends && type !== frame.type) {
        continue;
      }
      if (!ends && !retry) {
        // Another compaction started: this one never ended.
        break;
      }
      shown[start] = next;
      shown[next] = null;
      if (ends) {
        break;
      }
    }
  }
  return shown;
}

/**
 * The transcript's rows in order: each notice goes after the messages that preceded it (an operation's later notices
 * in its first one's row, `shownNotices`), tool results shown inside their call's card are left out, and the streaming
 * reply comes last; an assistant message with nothing to show gets no row (UI-1989); each message and the streaming reply say whether they continue their turn (UI-470).
 * A message of reads continues a row ending in reads, even when streaming (UI-765). Rows of completed OMFP calls
 * from one harness also join (UI-1796). As `squares`, all of a turn's work between two things the agent says joins
 * instead (UI-2130). Notices, records and day separators break every group.
 * The same array while the transcript, notices and streaming flags stay the same.
 */
export function items(state: ThreadState, detail: Detail = "full"): readonly Item[] {
  const squares = detail === "squares";
  const { lists } = DERIVED[detail];
  const joins = squares ? onlyWork : onlyReads;
  const streaming = state.streaming !== null;
  const liveJoins = state.streaming !== null && joins(state.streaming.message);
  const known = lists.get(state.transcript);
  if (
    known !== undefined &&
    known.notices === state.notices &&
    known.streaming === streaming &&
    known.liveJoins === liveJoins
  ) {
    return known.items;
  }
  const { called, results } = transcriptIndex(state.transcript);
  const result: Item[] = [];
  let notice = 0;
  const shown = shownNotices(state.notices);
  const noticesUpTo = (position: number) => {
    for (; notice < state.notices.length && (state.notices[notice]?.position ?? 0) <= position; notice++) {
      const index = shown[notice];
      if (index !== null && index !== undefined) {
        result.push({ key: `n${notice}`, kind: { type: "notice", index }, detail });
      }
    }
  };
  // Whether the current turn has shown an assistant message (and so its name line) yet.
  let answered = false;
  // The local day of the last shown message with a send time.
  let lastDay: number | undefined;
  // Only like groups continue across messages. Streaming can extend a run (of reads, or of any work as squares) but
  // never a group of receipts.
  let open: { readonly kind: "run" | Receipt; readonly joined: number[] } | undefined;
  // How many rows there were once the open row was added: one added after it closes it.
  let openAt = 0;
  for (const [index, { message }] of state.transcript.entries()) {
    noticesUpTo(index);
    if (message.role === "toolResult" && message.toolCallId !== undefined && called.has(message.toolCallId)) {
      continue;
    }
    if (message.role === "assistant" && showsNothing(message)) {
      continue;
    }
    const at = sentAt(message);
    const day = at === undefined ? undefined : startOfDay(at);
    const mark = at === undefined || day === lastDay ? undefined : { at, first: lastDay === undefined };
    lastDay = day ?? lastDay;
    const assistant = message.role === "assistant";
    const source = assistant && !squares ? receipts(message, results) : undefined;
    if (
      assistant &&
      open !== undefined &&
      openAt === result.length &&
      mark === undefined &&
      (open.kind === "run" ? joins(message) : source === open.kind)
    ) {
      open.joined.push(index);
      continue;
    }
    const kind = source ?? (assistant && endsWith(message, squares ? isWork : readsFile) ? "run" : undefined);
    open = kind ? { kind, joined: [] } : undefined;
    result.push({
      key: `m${index}`,
      kind: {
        type: "message",
        index,
        continues: assistant && answered,
        day: mark,
        joined: open?.joined ?? NOT_JOINED,
        live: false,
      },
      detail,
    });
    openAt = result.length;
    answered = assistant || (answered && message.role !== "user");
  }
  noticesUpTo(Number.POSITIVE_INFINITY);
  const last = result.at(-1);
  if (liveJoins && open?.kind === "run" && openAt === result.length && last?.kind.type === "message") {
    result[result.length - 1] = { ...last, kind: { ...last.kind, live: true } };
  } else if (streaming) {
    result.push({
      key: `m${state.transcript.length}`,
      kind: { type: "streaming", continues: answered },
      detail,
    });
  }
  lists.set(state.transcript, { notices: state.notices, streaming, liveJoins, items: result });
  return result;
}

const LAST_USER = new WeakMap<readonly TranscriptEntry[], Derived<number>>();

/** The index of the transcript's last user message, `-1` without one; computed once per transcript array. */
function lastUserIndex(transcript: readonly TranscriptEntry[]): number {
  return derive(LAST_USER, transcript, [], () => transcript.findLastIndex(({ message }) => message.role === "user"));
}

const LAST_PROMPT = new WeakMap<readonly TranscriptEntry[], Derived<number>>();

/** The index of the transcript's last non-steering user prompt, `-1` without one. */
function lastPromptIndex(transcript: readonly TranscriptEntry[]): number {
  return derive(LAST_PROMPT, transcript, [], () =>
    transcript.findLastIndex(({ message }) => message.role === "user" && message.steering !== true),
  );
}

/** Whether a committed call with no live run and no result cannot still run (aborted/errored reply, earlier turn, or
 * stopped/settled cold session). */
function unansweredInterrupted(
  state: ThreadState,
  message: AssistantMessage,
  messageIndex: number | undefined,
  run: ToolRun | undefined,
  result: ToolResultMessage | undefined,
): boolean {
  if (messageIndex === undefined || run !== undefined || result !== undefined) {
    return false;
  }
  if (message.stopReason === "aborted" || message.stopReason === "error") {
    return true;
  }
  if (messageIndex < lastPromptIndex(state.transcript)) {
    return true;
  }
  return (
    state.session !== null && state.settled && state.process.state !== "running" && state.process.state !== "starting"
  );
}

/**
 * Where `item` stands in its thread's conversation (UI-922): `past` once a user message follows the item's message,
 * else `open` while the thread is not settled and `latest` once it is. The reply being streamed is `open` while the
 * thread works; a notice is always `past`.
 */
export function turnOf(state: ThreadState, item: Item): Turn {
  const now = state.settled ? "latest" : "open";
  switch (item.kind.type) {
    case "streaming":
      return now;
    case "message":
      return item.kind.index >= lastUserIndex(state.transcript) ? now : "past";
    case "notice":
      return "past";
  }
}

/** A message's send time (omp's `timestamp`, ms): none when absent or not positive (recorded fixtures zero them). */
function sentAt(message: AgentMessage): number | undefined {
  const { timestamp } = message;
  return typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0 ? timestamp : undefined;
}

/** The start of the local calendar day holding `at` (ms). */
export function startOfDay(at: number): number {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** What a day separator shows: its label and the local date (`YYYY-MM-DD`) for `<time dateTime>`. */
export interface DaySeparator {
  readonly label: string;
  readonly date: string;
}

/**
 * The separator a day mark shows at `now` (UI-750), in the local time zone: `Today`, `Yesterday`, else the short
 * weekday, day and month (`Thu 12 Nov`), with the year when it is not this year's. None for the first message when it
 * was sent today. `locales` defaults to the user's.
 */
export function daySeparator(mark: DayMark, now: number, locales?: Intl.LocalesArgument): DaySeparator | undefined {
  const day = new Date(startOfDay(mark.at));
  const today = new Date(startOfDay(now));
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const date = `${String(day.getFullYear()).padStart(4, "0")}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  if (day.getTime() === today.getTime()) {
    return mark.first ? undefined : { label: strings.chat.today, date };
  }
  if (day.getTime() === yesterday.getTime()) {
    return { label: strings.chat.yesterday, date };
  }
  const year = day.getFullYear() === today.getFullYear() ? {} : { year: "numeric" as const };
  const label = new Intl.DateTimeFormat(locales, { weekday: "short", day: "numeric", month: "short", ...year }).format(
    day,
  );
  return { label, date };
}

/** Who wrote a message; `record` for tool results without a visible call, bash executions, summaries, … */
export type Role = "user" | "assistant" | "record";

/** One displayed part of a message. */
export type Block =
  /** Markdown for the assistant (UI-040), plain text for everyone else. */
  | { readonly type: "text"; readonly text: string }
  /** Collapsed by default (UI-041); `key` preserves an explicit choice while a live message settles (UI-694). */
  | { readonly type: "thinking"; readonly text: string; readonly key?: string }
  /** `src` loads it: the block's `url` in a thread's topic (UI-1609), else a data URL of its `data`. */
  | { readonly type: "image"; readonly mime: string; readonly data: string; readonly src: string }
  | { readonly type: "tool"; readonly card: ToolCard }
  /**
   * A run of two or more consecutive `read` calls, shown as one card (UI-765): their cards in call order
   * and the run's state, `running` while any of them is live, else `failed` when any failed.
   */
  | { readonly type: "readGroup"; readonly cards: readonly ToolCard[]; readonly status: CardStatus }
  | { readonly type: "omfpGroup"; readonly source: Channel; readonly cards: readonly ToolCard[] }
  /** One compact strip in call order. Each card remains available for inspection and export (UI-1989). */
  | { readonly type: "activity"; readonly cards: readonly ToolCard[] }
  /** All the work between two things the agent says, as `squares` show it: a strip in order (UI-2130). */
  | { readonly type: "steps"; readonly steps: readonly Step[] }
  /** A message kind without its own renderer: a one-line summary and its JSON. */
  | { readonly type: "record"; readonly summary: string; readonly json: string };

/** One square of a strip (UI-2130): a call or a thinking block. */
export type Step = Extract<Block, { type: "tool" | "thinking" }>;

/** A message ready to render. */
export interface MessageView {
  readonly role: Role;
  /** `You`, `Assistant`, or the record kind. */
  readonly label: string;
  readonly blocks: readonly Block[];
  /** The provider's error when the reply failed. */
  readonly error: string | undefined;
  /** A user message sent as steering. */
  readonly steering: boolean;
  /** The reply was interrupted (pi's `aborted` stop, an Abort): a neutral note, never an error. */
  readonly interrupted?: true;
  /** The reply overflowed the context window and pi compacted and retried: a quiet note, not an error (UI-1243). */
  readonly recovered?: true;
}

/** A view or block with the inputs it was derived from besides its source object. */
interface Derived<T> {
  readonly inputs: readonly unknown[];
  readonly value: T;
}

function sameInputs(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((input, index) => input === b[index]);
}

/** `make()` for `source` and `inputs`, or the value derived earlier from the same source and the same inputs. */
function derive<K extends object, T>(
  cache: WeakMap<K, Derived<T>>,
  source: K,
  inputs: readonly unknown[],
  make: () => T,
): T {
  const known = cache.get(source);
  if (known !== undefined && sameInputs(known.inputs, inputs)) {
    return known.value;
  }
  const value = make();
  cache.set(source, { inputs, value });
  return value;
}

const BLOCKS = new WeakMap<AssistantContent, Derived<Block>>();

/** What is derived for one {@link Detail}. */
interface Derivations {
  readonly lists: WeakMap<readonly TranscriptEntry[], ItemList>;
  readonly views: WeakMap<AgentMessage, Derived<MessageView>>;
  /** Groups of calls by the block of their first one; the same group while its calls' blocks stay. */
  readonly groups: WeakMap<Block, Derived<Block>>;
  /** Views of rows whose calls continue in the next messages (UI-765, UI-2130), by the row's own message. */
  readonly joined: WeakMap<AgentMessage, Derived<MessageView>>;
  readonly rows: WeakMap<object, RowContent>;
}

function derivations(): Derivations {
  return {
    lists: new WeakMap(),
    views: new WeakMap(),
    groups: new WeakMap(),
    joined: new WeakMap(),
    rows: new WeakMap(),
  };
}

/** One set per detail: a window may show both, the chat and its Thinking tab (UI-2133), and neither may undo what the
 * other keeps from one delta to the next (UI-191). */
const DERIVED: Readonly<Record<Detail, Derivations>> = { full: derivations(), squares: derivations() };

/** The run and the result of each tool call of `message`: what its view depends on besides the message itself. */
function toolInputs(state: ThreadState, message: AgentMessage, messageIndex: number | undefined): unknown[] {
  return message.role === "assistant"
    ? (message.content ?? []).flatMap((block) => {
        if (block.type !== "toolCall") {
          return [];
        }
        const [run, result, nested] = callInputs(state, block.id ?? "");
        return [run, result, nested, unansweredInterrupted(state, message, messageIndex, run, result)];
      })
    : [];
}

/** The view of `state.transcript[index]`; the same object while the message, its tool runs and results stay. */
export function messageView(state: ThreadState, index: number, detail: Detail = "full"): MessageView {
  const entry = state.transcript[index];
  if (entry === undefined) {
    return { role: "record", label: strings.chat.missingMessage, blocks: [], error: undefined, steering: false };
  }
  const { message } = entry;
  const recovered = recoveredOverflow(state, index);
  return derive(
    DERIVED[detail].views,
    message,
    [entry.message_id, recovered, ...toolInputs(state, message, index)],
    () => {
      switch (message.role) {
        case "user":
          return {
            role: "user",
            label: strings.chat.roleUser,
            blocks: contentBlocks(message.content),
            error: undefined,
            steering: message.steering === true,
          };
        case "assistant": {
          const view = assistantView(state, message, entry.message_id, detail, false, index);
          return recovered ? { ...view, error: undefined, recovered: true } : view;
        }
        case "bashExecution":
          return bashView(message);
        default:
          return recordView(message);
      }
    },
  );
}

/**
 * Whether `state.transcript[index]` is a reply that failed on a context overflow pi recovered from (UI-1243): right
 * after it (its notices' position) pi compacted for an overflow, without error or abort, to send the request again.
 */
function recoveredOverflow(state: ThreadState, index: number): boolean {
  const message = state.transcript[index]?.message;
  if (message?.role !== "assistant" || message.stopReason !== "error") {
    return false;
  }
  return state.notices.some(
    ({ position, frame }) =>
      position === index + 1 &&
      frame.type === "compaction_end" &&
      frame.data.reason === "overflow" &&
      frame.data.willRetry &&
      !frame.data.aborted &&
      frame.data.errorMessage === undefined,
  );
}

/**
 * The provider's count of the context before `position` messages (UI-1244): the input of the last reply among them
 * the provider counted (`input`, `cacheRead` and `cacheWrite` of its usage), passing over failed replies, whose usage
 * is all zeros (an overflow's); `undefined` without one.
 */
function countedContext(state: ThreadState, position: number): number | undefined {
  for (let index = Math.min(position, state.transcript.length) - 1; index >= 0; index--) {
    const message = state.transcript[index]?.message;
    if (message?.role !== "assistant") {
      continue;
    }
    const usage = isObject(message.usage) ? message.usage : {};
    const count = (key: string) => (typeof usage[key] === "number" ? usage[key] : 0);
    const total = count("input") + count("cacheRead") + count("cacheWrite");
    if (total > 0) return total;
  }
  return undefined;
}

/**
 * The user's own shell command (`!command` in the composer, pi's `bashExecution` message) as the card of a `bash` call:
 * its command and output, failed on a non-zero exit, interrupted (neutral) when the user aborted it (UI-1060); a record
 * row, so it starts no turn.
 */
function bashView(message: AgentMessage): MessageView {
  const fields: Readonly<Record<string, unknown>> = message;
  const command = typeof fields.command === "string" ? fields.command : "";
  const output = typeof fields.output === "string" ? fields.output : "";
  const cancelled = fields.cancelled === true;
  const exitCode = cancelled || typeof fields.exitCode !== "number" ? undefined : fields.exitCode;
  const timestamp = typeof fields.timestamp === "number" ? fields.timestamp : undefined;
  const id = `bash-${timestamp ?? command}`;
  const result: ToolResultMessage = {
    role: "toolResult",
    toolCallId: id,
    toolName: "bash",
    content: [
      { type: "text", text: exitCode === undefined || exitCode === 0 ? output : `${output}\n[exit ${exitCode}]` },
    ],
    isError: exitCode !== undefined && exitCode !== 0,
    ...(timestamp === undefined ? {} : { timestamp }),
  };
  const called = toolCard(
    id,
    { type: "toolCall", id, name: "bash", arguments: { command } },
    undefined,
    result,
    undefined,
  );
  // An aborted command has no exit code to show, not even the `0` a result without one gets.
  const card: ToolCard = cancelled
    ? {
        ...called,
        status: "interrupted",
        view: called.view.kind === "bash" ? { ...called.view, exitCode: undefined } : called.view,
      }
    : called;
  return {
    role: "record",
    label: strings.chat.records.bashExecution ?? "bash",
    blocks: [{ type: "tool", card }],
    error: undefined,
    steering: false,
  };
}

/** The view of the reply being streamed, if any; unchanged blocks keep their identity from one delta to the next. */
export function streamingView(state: ThreadState, detail: Detail = "full"): MessageView | undefined {
  if (state.streaming === null) {
    return undefined;
  }
  const { message, message_id: messageId } = state.streaming;
  return derive(DERIVED[detail].views, message, [messageId, ...toolInputs(state, message, undefined)], () =>
    assistantView(state, message, messageId, detail, true, undefined),
  );
}

function assistantView(
  state: ThreadState,
  message: AssistantMessage,
  messageId: string | null,
  detail: Detail,
  live: boolean,
  messageIndex: number | undefined,
): MessageView {
  const blocks = assistantBlocks(state, message, messageId, messageIndex);
  return {
    role: "assistant",
    label: strings.chat.roleAssistant,
    blocks: detail === "squares" ? gatherSteps(blocks, live) : groupTools(state, blocks, canFoldReceipts(message)),
    ...outcome([message]),
    steering: false,
  };
}

/** The display blocks of an assistant message's content, before its tools are grouped. */
function assistantBlocks(
  state: ThreadState,
  message: AssistantMessage,
  messageId: string | null,
  messageIndex: number | undefined,
): Block[] {
  const completedAt = typeof message.completedAt === "number" ? message.completedAt : undefined;
  const calledAt = completedAt ?? message.timestamp;
  return (message.content ?? []).flatMap((block, index): Block[] => {
    const thinkingKey = messageId === null ? {} : { key: `message/${messageId}/thinking/${index}` };
    switch (block.type) {
      case "text":
        return [derive(BLOCKS, block, [], () => ({ type: "text", text: block.text ?? "" }))];
      case "thinking":
        return [
          derive(BLOCKS, block, [messageId, index], () => ({
            type: block.narration === true ? "text" : "thinking",
            text: block.thinking ?? "",
            ...(block.narration === true ? {} : thinkingKey),
          })),
        ];
      case "redactedThinking":
        return [
          derive(BLOCKS, block, [messageId, index], () => ({
            type: "thinking",
            text: strings.chat.redactedThinking,
            ...thinkingKey,
          })),
        ];
      case "image":
        return [derive(BLOCKS, block, [], () => imageBlock(block))];
      case "toolCall": {
        const id = block.id ?? "";
        const [run, result, nested] = callInputs(state, id);
        const interrupted = unansweredInterrupted(state, message, messageIndex, run, result);
        return [
          derive(BLOCKS, block, [run, result, nested, calledAt, interrupted], () => ({
            type: "tool",
            card: toolCard(id, block, run, result, calledAt, nestedRuns(state.tools), interrupted),
          })),
        ];
      }
      default:
        return [];
    }
  });
}

/**
 * The view of a row whose tools span messages (UI-765, UI-1796, UI-2130). The message at `index` precedes the tools of
 * the messages `joined` and, when `live`, those of the streaming reply. The same object while
 * those messages, their tool runs and results stay.
 */
function joinedView(
  state: ThreadState,
  index: number,
  joined: readonly number[],
  live: boolean,
  detail: Detail,
): MessageView {
  const parts: { message: AssistantMessage; messageId: string | null; index: number | undefined }[] = [];
  for (const at of [index, ...joined]) {
    const entry = state.transcript[at];
    if (entry?.message.role === "assistant") {
      parts.push({ message: entry.message, messageId: entry.message_id, index: at });
    }
  }
  if (live && state.streaming !== null) {
    parts.push({ message: state.streaming.message, messageId: state.streaming.message_id, index: undefined });
  }
  const [first] = parts;
  if (first === undefined) {
    return messageView(state, index, detail);
  }
  const inputs = parts.flatMap(({ message, messageId, index: at }) => [
    message,
    messageId,
    ...toolInputs(state, message, at),
  ]);
  return derive(DERIVED[detail].joined, first.message, inputs, () => {
    const blocks = parts.flatMap(({ message, messageId, index: at }) => assistantBlocks(state, message, messageId, at));
    return {
      role: "assistant",
      label: strings.chat.roleAssistant,
      blocks:
        detail === "squares"
          ? gatherSteps(blocks, live)
          : groupTools(
              state,
              blocks,
              parts.every(({ message }) => canFoldReceipts(message)),
            ),
      ...outcome(parts.map(({ message }) => message)),
      steering: false,
    };
  });
}

/**
 * The error or the interruption of a reply made of `messages` (the first's error): pi words an aborted run's stop as an
 * error ("The operation was aborted."), which is the user's own Abort, not a failure.
 */
function outcome(messages: readonly AssistantMessage[]): Pick<MessageView, "error" | "interrupted"> {
  return messages.some((message) => message.stopReason === "aborted")
    ? { error: undefined, interrupted: true }
    : { error: messages[0]?.errorMessage };
}

type ToolBlock = Extract<Block, { type: "tool" }>;

/**
 * Whether a native call was recorded with its outcome alone, without what it was given and returned (UI-1782): its mark
 * says all there is to say of it.
 */
function outcomeOnly(card: ToolCard): boolean {
  const word = card.status === "succeeded" ? "completed" : card.status;
  return (
    card.argumentsUnavailable === true &&
    !card.summary &&
    (!card.result || card.result === word) &&
    card.view.kind === "generic" &&
    card.images.length === 0 &&
    card.nested.length === 0
  );
}

/** Whether `step` has more to show than its square (UI-2131). */
export function opensStep(step: Step): boolean {
  return step.type === "thinking" || !outcomeOnly(step.card);
}

/**
 * `blocks` with each run of work as one strip (UI-2130). Blank text and thinking show nothing and part nothing, except
 * the thinking a `live` reply has just begun, whose square shows before its first word. A card for the user stays.
 */
function gatherSteps(blocks: readonly Block[], live: boolean): Block[] {
  const gathered: Block[] = [];
  let run: Step[] = [];
  const close = () => {
    const [first] = run;
    if (first !== undefined) {
      const steps = Object.freeze(run);
      gathered.push(derive(DERIVED.squares.groups, first, steps, () => ({ type: "steps", steps })));
      run = [];
    }
  };
  for (const [index, block] of blocks.entries()) {
    const blank = (block.type === "text" || block.type === "thinking") && block.text.trim() === "";
    if (blank && !(live && block.type === "thinking" && index === blocks.length - 1)) {
      continue;
    }
    if (block.type === "thinking" || (block.type === "tool" && !["ask", "card"].includes(block.card.view.kind))) {
      run.push(block);
    } else {
      close();
      gathered.push(block);
    }
  }
  close();
  return gathered;
}

/** Read groups keep their own status. Successful OMFP calls fold; bare native completions and failures join a strip. */
function groupKind(card: ToolCard, results: TranscriptIndex["results"] | undefined): "read" | Receipt | undefined {
  if (card.name === "read" && card.view.kind === "read") return "read";
  const failed = card.status === "failed";
  if (
    !results ||
    (card.status !== "succeeded" && !failed) ||
    !card.toolCallId ||
    card.view.kind !== "generic" ||
    card.images.length ||
    card.nested.length
  )
    return;
  const result = results.get(card.toolCallId);
  if (failed && result?.isError !== true) return;
  return receipt(card.name, result, outcomeOnly(card));
}

/** UI-765, UI-1796, UI-1989. Group runs of like cards, retaining any blanks outside the run. */
function groupTools(state: ThreadState, blocks: readonly Block[], foldReceipts: boolean): Block[] {
  const results = foldReceipts ? transcriptIndex(state.transcript).results : undefined;
  const grouped: Block[] = [];
  let run: ToolBlock[] = [];
  let kind: ReturnType<typeof groupKind>;
  let blanks: Block[] = [];
  const close = () => {
    const [first] = run;
    const source = kind;
    if (first && source && (run.length > 1 || source === "activity")) {
      const calls = run;
      grouped.push(
        derive(DERIVED.full.groups, first, calls, () => {
          if (source === "read") return readGroup(calls);
          const cards = Object.freeze(calls.map((b) => b.card));
          return source === "activity" ? { type: "activity", cards } : { type: "omfpGroup", source, cards };
        }),
      );
    } else {
      grouped.push(...run);
    }
    grouped.push(...blanks);
    run = [];
    kind = undefined;
    blanks = [];
  };
  for (const block of blocks) {
    const next = block.type === "tool" && groupKind(block.card, results);
    if (block.type === "tool" && next) {
      if (kind && kind !== next) close();
      kind = next;
      run.push(block);
      blanks = [];
    } else if (run.length > 0 && (block.type === "text" || block.type === "thinking") && block.text.trim() === "") {
      blanks.push(block);
    } else {
      close();
      grouped.push(block);
    }
  }
  close();
  return grouped;
}

function readGroup(reads: readonly ToolBlock[]): Block {
  const cards = reads.map((read) => read.card);
  const live = cards.some(
    (card) => card.status === "composing" || card.status === "pending" || card.status === "running",
  );
  const failed = cards.some((card) => card.status === "failed");
  return { type: "readGroup", cards, status: live ? "running" : failed ? "failed" : "succeeded" };
}

/** What a transcript row shows. */
export type RowContent =
  /** A message; one that `continues` its turn shows no name line (UI-470). */
  | { readonly type: "message"; readonly view: MessageView; readonly streaming: boolean; readonly continues: boolean }
  /** omp's own bookkeeping, as a muted row (UI-043). */
  | { readonly type: "system"; readonly row: SystemRow }
  | { readonly type: "notice"; readonly row: NoticeRow };

/** `content`, or the equal content `rows` has for `source` (so a memoized row skips rendering). */
function rowFor(rows: Derivations["rows"], source: object, content: RowContent): RowContent {
  const known = rows.get(source);
  if (known !== undefined && sameContent(known, content)) {
    return known;
  }
  rows.set(source, content);
  return content;
}

function sameContent(a: RowContent, b: RowContent): boolean {
  switch (a.type) {
    case "message":
      return b.type === "message" && a.view === b.view && a.streaming === b.streaming && a.continues === b.continues;
    case "system":
    case "notice":
      return a.type === b.type;
  }
}

/**
 * What `item` shows; the same object while its inputs stay the same, so a delta of the streaming reply leaves every
 * other row's content as it was (UI-191). `undefined` when the item points past the state.
 */
export function rowContent(state: ThreadState, item: Item): RowContent | undefined {
  const { detail } = item;
  const { rows } = DERIVED[detail];
  switch (item.kind.type) {
    case "message": {
      const message = state.transcript[item.kind.index]?.message;
      if (message === undefined) {
        return undefined;
      }
      const known = rows.get(message);
      if (known?.type === "system") {
        return known;
      }
      const system = systemMessage(message);
      return system === undefined
        ? rowFor(rows, message, {
            type: "message",
            view:
              item.kind.joined.length === 0 && !item.kind.live
                ? messageView(state, item.kind.index, detail)
                : joinedView(state, item.kind.index, item.kind.joined, item.kind.live, detail),
            streaming: item.kind.live,
            continues: item.kind.continues,
          })
        : rowFor(rows, message, { type: "system", row: system });
    }
    case "notice": {
      const notice = state.notices[item.kind.index];
      if (notice === undefined) {
        return undefined;
      }
      const known = rows.get(notice);
      if (known !== undefined) {
        return known;
      }
      const counted = notice.frame.type === "compaction_end" ? countedContext(state, notice.position) : undefined;
      return rowFor(rows, notice, { type: "notice", row: noticeRow(notice.frame, counted) });
    }
    case "streaming": {
      const view = streamingView(state, detail);
      return view === undefined || state.streaming === null
        ? undefined
        : rowFor(rows, state.streaming.message, {
            type: "message",
            view,
            streaming: true,
            continues: item.kind.continues,
          });
    }
  }
}

/** The view of a message this window sent and the transcript does not have yet (UI-1979). */
export function sentMessageView(message: string, images: readonly ImageContent[]): MessageView {
  const parts: readonly UserContent[] = [
    ...(message === "" ? [] : [{ type: "text" as const, text: message }]),
    ...images,
  ];
  return {
    role: "user",
    label: strings.chat.roleUser,
    blocks: contentBlocks(parts),
    error: undefined,
    steering: false,
  };
}

function contentBlocks(content: string | readonly UserContent[] | undefined): Block[] {
  if (content === undefined) {
    return [];
  }
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  return content.map((part) => (part.type === "text" ? { type: "text", text: part.text ?? "" } : imageBlock(part)));
}

/** The block of an image part, by its `url` or its base64 `data`. */
function imageBlock(part: ImageContent): Block {
  const mime = part.mimeType ?? "image/png";
  return { type: "image", mime, data: part.data ?? "", src: imageSource(mime, part.data, part.url) ?? "" };
}

/** Fields whose value summarizes a record, by preference. */
const SUMMARY_KEYS = ["content", "summary", "command", "code", "output", "text"] as const;

/** A generic row for message kinds without their own renderer: kind label, one-line summary, JSON (if summarized). */
function recordView(message: AgentMessage): MessageView {
  const fields: Readonly<Record<string, unknown>> = message;
  const key = SUMMARY_KEYS.find((name) => fields[name] !== undefined);
  const summary = oneLine(key === undefined ? "" : textOf(fields[key]), 200);
  return {
    role: "record",
    label: strings.chat.records[message.role] ?? message.role,
    blocks: summary === "" ? [] : [{ type: "record", summary, json: prettyJson(message) }],
    error: undefined,
    steering: false,
  };
}

/** A string, or the text parts of a content list, or compact JSON. */
function textOf(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.flatMap((part) => (isObject(part) && typeof part.text === "string" ? [part.text] : [])).join(" ");
  }
  return JSON.stringify(value) ?? "";
}

/** The longest text an outline entry keeps of its message. */
const OUTLINE_TEXT = 200;

/**
 * One message row of the transcript as an outline of the conversation shows it (UI-1250): where it is, who wrote it,
 * when, and the start of its first text on one line (empty for a message of tool calls only).
 */
export interface OutlineEntry {
  /** The transcript row (`transcriptItems`' index). */
  readonly row: number;
  /** The message's index in the state's transcript. */
  readonly message: number;
  readonly role: Role;
  readonly text: string;
  /** When it was sent (ms), when known. */
  readonly at: number | undefined;
  /** A user message sent as steering. */
  readonly steering: boolean;
}

const OUTLINES = new WeakMap<readonly Item[], Derived<readonly OutlineEntry[]>>();

/** Joined rows add work only. Read the leading message without constructing offscreen cards or images (UI-042). */
function outlineText(message: AgentMessage, state: ThreadState, item: Item): string {
  if (message.role === "user") {
    const content = message.content;
    return typeof content === "string" ? content : (content?.find((part) => part.type === "text")?.text ?? "");
  }
  if (message.role !== "assistant") return "";
  let sawTool = false;
  for (const block of message.content ?? []) {
    if (block.type === "toolCall") sawTool = true;
    const text =
      block.type === "text"
        ? (block.text ?? "")
        : block.type === "thinking" && block.narration === true
          ? (block.thinking ?? "")
          : undefined;
    if (text === undefined) continue;
    if (text.trim() !== "") return text;
    if (item.detail === "squares") continue;
    if (!sawTool) return "";
    // Full detail discards blanks between grouped cards only. Let the renderer settle this ambiguous case.
    const content = rowContent(state, item);
    return content?.type === "message" ? (content.view.blocks.find((part) => part.type === "text")?.text ?? "") : "";
  }
  return "";
}

/**
 * The message rows of `items` (`transcriptItems(state)`), in order; pi's bookkeeping rows and notices are left out. Kept
 * by the item list and the transcript, so a streamed delta gives the same outline.
 */
export function transcriptOutline(state: ThreadState, items: readonly Item[]): readonly OutlineEntry[] {
  return derive(OUTLINES, items, [state.transcript], () =>
    items.flatMap((item, row): OutlineEntry[] => {
      if (item.kind.type !== "message") return [];
      const message = state.transcript[item.kind.index]?.message;
      if (message === undefined || systemMessage(message) !== undefined) return [];
      return [
        {
          row,
          message: item.kind.index,
          role: message.role === "user" || message.role === "assistant" ? message.role : "record",
          text: oneLine(outlineText(message, state, item), OUTLINE_TEXT),
          at: sentAt(message),
          steering: message.role === "user" && message.steering === true,
        },
      ];
    }),
  );
}

/** Layout constants for unmeasured row height estimates (UI-042). */
const DEFAULT_CONTENT_WIDTH_PX = 680;
const MIN_TEXT_WIDTH_PX = 200;
const MAX_PROSE_WIDTH_PX = 560;
const CONTAINER_CHROME_PX = 32;
const ROW_PADDING_PX = 16;
const ROLE_HEADER_PX = 28;
const DAY_SEPARATOR_PX = 28;
const PROSE_LINE_PX = 22;
const PARAGRAPH_GAP_PX = 10;
const CODE_LINE_PX = 19;
const CODE_BLOCK_CHROME_PX = 36;
const IMAGE_BLOCK_PX = 240;
const THINKING_BLOCK_PX = 34;
const TOOL_CARD_PX = 44;
const ERROR_BLOCK_PX = 72;
const STRIP_BLOCK_PX = 20;
const NOTICE_ROW_PX = 48;
const SYSTEM_ROW_PX = 40;
const BLOCK_GAP_PX = 8;
const CHAR_WIDTH_PX = 7.5;
const MAX_ESTIMATE_SCAN_CHARS = 8192;

function hasNonSpace(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 32) {
      return true;
    }
  }
  return false;
}

function isFence(text: string, start: number, end: number): boolean {
  if (end - start < 3) {
    return false;
  }
  const ch = text.charCodeAt(start);
  return (ch === 96 || ch === 126) && text.charCodeAt(start + 1) === ch && text.charCodeAt(start + 2) === ch;
}

/**
 * Estimates the rendered height (px) of a prose/Markdown string at `charsPerLine` without allocating substrings or
 * parsing Markdown, bounded to O(1) work on huge pastes.
 */
function estimateTextHeight(text: string, charsPerLine: number): number {
  if (text.length === 0) {
    return 0;
  }
  const limit = Math.min(text.length, MAX_ESTIMATE_SCAN_CHARS);
  let pos = 0;
  let inCode = false;
  let height = 0;
  let prevBlank = true;
  let hasVisible = false;
  while (pos < limit) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl < 0 || nl >= limit ? limit : nl;
    let start = pos;
    while (start < lineEnd && text.charCodeAt(start) <= 32) {
      start += 1;
    }
    let end = lineEnd;
    while (end > start && text.charCodeAt(end - 1) <= 32) {
      end -= 1;
    }
    if (isFence(text, start, end)) {
      inCode = !inCode;
      if (inCode) {
        height += CODE_BLOCK_CHROME_PX;
        hasVisible = true;
      }
      prevBlank = false;
    } else if (inCode) {
      height += CODE_LINE_PX;
      hasVisible = true;
    } else if (start === end) {
      if (!prevBlank) {
        height += PARAGRAPH_GAP_PX;
        prevBlank = true;
      }
    } else {
      height += Math.max(1, Math.ceil((end - start) / charsPerLine)) * PROSE_LINE_PX;
      prevBlank = false;
      hasVisible = true;
    }
    pos = lineEnd + 1;
  }
  if (!hasVisible) {
    return 0;
  }
  return text.length > limit ? Math.round(height * (text.length / limit)) : height;
}

function estimateAssistantBlocks(message: AssistantMessage, detail: Detail, charsPerLine: number): number {
  let height = 0;
  let blockCount = 0;
  let inWorkRun = false;
  let inReadRun = false;
  for (const block of message.content ?? []) {
    if (block.type === "text") {
      const h = estimateTextHeight(block.text ?? "", charsPerLine);
      if (h > 0) {
        inWorkRun = false;
        inReadRun = false;
        height += h;
        blockCount += 1;
      }
    } else if (block.type === "image") {
      inWorkRun = false;
      inReadRun = false;
      height += IMAGE_BLOCK_PX;
      blockCount += 1;
    } else if (detail === "squares" && isWork(block)) {
      inReadRun = false;
      if (!inWorkRun) {
        inWorkRun = true;
        height += STRIP_BLOCK_PX;
        blockCount += 1;
      }
    } else if (block.type === "thinking") {
      inWorkRun = false;
      inReadRun = false;
      if (block.narration === true) {
        const h = estimateTextHeight(block.thinking ?? "", charsPerLine);
        if (h > 0) {
          height += h;
          blockCount += 1;
        }
      } else if (hasNonSpace(block.thinking ?? "")) {
        height += THINKING_BLOCK_PX;
        blockCount += 1;
      }
    } else if (block.type === "redactedThinking") {
      inWorkRun = false;
      inReadRun = false;
      height += THINKING_BLOCK_PX;
      blockCount += 1;
    } else if (block.type === "toolCall") {
      inWorkRun = false;
      if (block.name === "read") {
        if (!inReadRun) {
          inReadRun = true;
          height += TOOL_CARD_PX;
          blockCount += 1;
        }
      } else {
        inReadRun = false;
        height += TOOL_CARD_PX;
        blockCount += 1;
      }
    }
  }
  height += Math.max(0, blockCount - 1) * BLOCK_GAP_PX;
  if (message.errorMessage !== undefined) {
    height += ERROR_BLOCK_PX;
  }
  return height;
}

/**
 * Cheap content-aware height estimate (px) for an unmeasured virtualized transcript row (UI-042).
 *
 * Reads only raw message structure without constructing offscreen row views, tool cards, or JSON previews, keeping
 * first-screen layout O(1) per row while preventing huge estimate-to-actual drift (and iOS deferred-hold runaway) when
 * scrolling up through long unmeasured history on narrow phone screens.
 */
export function estimateRowHeight(state: ThreadState, row: Item, contentWidth = DEFAULT_CONTENT_WIDTH_PX): number {
  const effectiveWidth = Math.min(MAX_PROSE_WIDTH_PX, Math.max(MIN_TEXT_WIDTH_PX, contentWidth - CONTAINER_CHROME_PX));
  const charsPerLine = Math.max(24, Math.floor(effectiveWidth / CHAR_WIDTH_PX));
  switch (row.kind.type) {
    case "notice":
      return NOTICE_ROW_PX;
    case "streaming": {
      const message = state.streaming?.message;
      const header = row.kind.continues ? 0 : ROLE_HEADER_PX;
      const body =
        message === undefined
          ? PROSE_LINE_PX
          : Math.max(PROSE_LINE_PX, estimateAssistantBlocks(message, row.detail, charsPerLine));
      return ROW_PADDING_PX + header + body;
    }
    case "message": {
      const message = state.transcript[row.kind.index]?.message;
      if (message === undefined) {
        return NOTICE_ROW_PX;
      }
      if (systemMessage(message) !== undefined) {
        return SYSTEM_ROW_PX;
      }
      const day = row.kind.day === undefined ? 0 : DAY_SEPARATOR_PX;
      const header = row.kind.continues ? 0 : ROLE_HEADER_PX;
      if (message.role === "user") {
        let body = 0;
        if (typeof message.content === "string") {
          body = estimateTextHeight(message.content, charsPerLine);
        } else {
          let parts = 0;
          for (const part of message.content ?? []) {
            if (part.type === "text") {
              const h = estimateTextHeight(part.text ?? "", charsPerLine);
              if (h > 0) {
                body += h;
                parts += 1;
              }
            } else {
              body += IMAGE_BLOCK_PX;
              parts += 1;
            }
          }
          body += Math.max(0, parts - 1) * BLOCK_GAP_PX;
        }
        return ROW_PADDING_PX + day + header + Math.max(PROSE_LINE_PX, body);
      }
      if (message.role === "assistant") {
        const body = estimateAssistantBlocks(message, row.detail, charsPerLine);
        const stripWrap = row.detail === "squares" && row.kind.joined.length > 20 ? 12 : 0;
        return ROW_PADDING_PX + day + header + Math.max(STRIP_BLOCK_PX, body) + stripWrap;
      }
      return ROW_PADDING_PX + day + ROLE_HEADER_PX + TOOL_CARD_PX;
    }
  }
}
