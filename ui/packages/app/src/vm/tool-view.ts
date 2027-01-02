/**
 * Specialized tool cards (UI-050, UI-051): what each card shows, read from the argument and result shapes recorded
 * from the pinned omp (`fixtures/threads/<omp>/*tool_call*.jsonl`, `crates/omfp-daemon/tests/contract_tool_cards.rs`).
 * Tools without a recorded shape keep the fallback card (`generic`). omp's discoverable tools run as tool commands
 * inside a `bash` call (`ast_grep …`), and ran as `xd://` devices in omp 18.x (a `write` of their JSON
 * arguments to `xd://<tool>`): `deviceCall` turns such a call back into one of the tool (UI-915). While the model
 * writes a call's arguments, its view is built from those parsed so far (UI-054); an `edit` shows omp's diff preview
 * until its result (UI-055).
 */

import type { BackgroundJob, JobState } from "@omfp/core";
import type { DiffLine } from "@omfp/kit";
import { languageOfPath } from "@omfp/kit";
import type { Workspace } from "@omfp/protocol";
import { isObject as isRecord } from "../sdk/json.ts";
import { strings } from "../strings/index.ts";
import { type AstMatch, astEditDiffs, astMatches, type EditedFile } from "./code-intel.ts";
import { cardQuestion } from "./form/data.ts";
import { parseHtmlForm } from "./form/parse.ts";

const text = strings.chat.tool;

/** A task of the `todo` tool. */
export interface TodoTask {
  readonly content: string;
  /** omp's status: `pending`, `in_progress`, `completed`, or another it may add. */
  readonly status: string;
}

/** One subagent of a `task` call: a child thread (AGT-422). */
export interface SubagentRun {
  readonly name: string;
  /** The agent kind (`task`, `scout`, …). */
  readonly agent: string;
  readonly task: string;
  /** Its thread, which the card opens (UI-1066); `undefined` until the daemon reports it. */
  readonly threadId: string | undefined;
  /**
   * `pending` until omp reports it, then omp's status (`running`, `completed`, `failed`, `aborted`, …); `failed` when the
   * call ended without its result.
   */
  readonly status: string;
  /** What it does now (its current tool's intent), else what it did last. */
  readonly activity: string | undefined;
  /** Tool calls so far. */
  readonly tools: number;
  /** Its final output, else its latest output line. */
  readonly output: string | undefined;
  /** Its model requests so far against the budget its item gave (AGT-467); `undefined` without a budget. */
  readonly budget: { readonly requests: number; readonly budget: number } | undefined;
  /** The thinking level its item gave (AGT-529). */
  readonly effort: string | undefined;
}

/** What the card of one call shows besides its header. */
export type ToolView =
  | { readonly kind: "generic" }
  | {
      readonly kind: "bash";
      readonly command: string;
      /** The directory given to the call, when not the thread's. */
      readonly cwd: string | undefined;
      /** The output so far while it runs, then the result's text; a background job's own output. */
      readonly output: string | undefined;
      readonly exitCode: number | undefined;
      /** The omp background job the call became (UI-270): its id and state. */
      readonly background: { readonly jobId: string; readonly state: JobState } | undefined;
    }
  | {
      readonly kind: "read";
      readonly path: string;
      /** The selector the path was given with (`50-80`), shown after it in a read group (UI-765). */
      readonly selector: string | undefined;
      /** The selector of the path (`50-80`), else the lines omp returned (`1–9 of 9`). */
      readonly range: string | undefined;
      /** The first line it read (the selector's, else the first line omp returned), where the file opens. */
      readonly line: number | undefined;
      readonly language: string | undefined;
      readonly content: string | undefined;
      readonly directory: boolean;
    }
  | {
      readonly kind: "fetch";
      readonly url: string;
      readonly content: string | undefined;
      /** omp's notes on the fetch (`Failed to fetch URL (HTTP 404)`). */
      readonly notes: readonly string[];
    }
  | {
      readonly kind: "edit";
      readonly path: string | undefined;
      /** The change omp applied (`details.diff`). */
      readonly diff: readonly DiffLine[] | undefined;
      /** omp's preview of the change while the call is written and runs, each file's diff or error (UI-055). */
      readonly preview: readonly EditPreviewFile[];
      /** The edit as the agent wrote it (shown while it runs and when it failed). */
      readonly input: string | undefined;
      readonly language: string | undefined;
    }
  | {
      readonly kind: "write";
      readonly path: string;
      readonly content: string | undefined;
      readonly language: string | undefined;
    }
  | {
      readonly kind: "search";
      readonly query: string;
      /** Where it searched (`grep`'s path, the folder of a `glob`). */
      readonly scope: string | undefined;
      /** Matching files with their match counts when known, and an `ast_grep`'s matches (UI-916). */
      readonly files: readonly SearchFile[] | undefined;
      /** `2 matches in 1 file`. */
      readonly total: string | undefined;
      readonly truncated: boolean;
    }
  | {
      readonly kind: "ast_edit";
      /** The first rewrite's pattern, ` (+N more)` when there are several. */
      readonly pattern: string;
      /** The files the rewrite changes, each with its changed code as diff lines (UI-917). */
      readonly files: readonly AstEditFile[];
      /** `1 replacement in 1 file`. */
      readonly total: string | undefined;
      /** omp stages an `ast_edit` as a preview until the agent resolves it (the `resolve` command). */
      readonly applied: boolean;
      readonly truncated: boolean;
    }
  | {
      readonly kind: "resolve";
      /** `apply` or `discard`, omp's word for what the agent did with the staged preview. */
      readonly action: string;
      /** What was staged (`AST Edit: 1 replacement in 1 file`). */
      readonly label: string | undefined;
      readonly reason: string | undefined;
      /** The files an applied preview changed (UI-917). */
      readonly files: readonly EditedFile[];
    }
  | { readonly kind: "todo"; readonly op: string; readonly phases: readonly TodoPhase[] }
  | {
      readonly kind: "web_search";
      readonly query: string;
      readonly links: readonly { readonly title: string; readonly url: string; readonly snippet: string }[];
    }
  | {
      readonly kind: "ask";
      readonly questions: readonly { readonly question: string; readonly answer: string | undefined }[];
    }
  | { readonly kind: "task"; readonly context: string | undefined; readonly agents: readonly SubagentRun[] }
  | {
      readonly kind: "card";
      /** The widget reference of an `omfp_card` call (AGT-096), a bare name as `./widgets/<name>`; `undefined` for a
       * `code` card. */
      readonly reference: string | undefined;
      /** The source of a one-file card (PRT-225). */
      readonly code: string | undefined;
      /** The component's props. */
      readonly props: Readonly<Record<string, unknown>>;
      readonly title: string | undefined;
      readonly wait: boolean;
      readonly answer: CardAnswerView;
      /** Whether the call was allowed, and so its `code` may run in this window (UI-1740). */
      readonly allowed: boolean;
    }
  | {
      readonly kind: "mount";
      /** The mount id of an `omfp_call` of `views.mount` or `views.mount_update`. */
      readonly id: string;
      /** The widget reference it mounts, as given. */
      readonly reference: string | undefined;
      /** The widget's source when given inline, shown as it is written (UI-054). */
      readonly code: string | undefined;
      /** The props it sets (`views.mount_update` merges them, a `null` deleting one). */
      readonly props: Readonly<Record<string, unknown>> | undefined;
    }
  | {
      readonly kind: "codemode";
      /** The script, shown as it is written (UI-054, UI-1161). */
      readonly code: string | undefined;
    };

/** Where the answer of a card stands (UI-921), what `useAnswer().state` says. */
export type AnswerState = "none" | "waiting" | "submitted" | "cancelled" | "timeout" | "aborted";

/** A card's answer: its state and, once `submitted`, the submitted value. */
export interface CardAnswerView {
  readonly state: AnswerState;
  readonly value: unknown;
}

/** A phase of the `todo` list. */
export interface TodoPhase {
  readonly name: string;
  readonly tasks: readonly TodoTask[];
}

/** A file of a search result. */
export interface SearchFile {
  readonly path: string;
  readonly count: number | undefined;
  /** An `ast_grep`'s matches in the file; none for `grep` and `glob`, whose details list files only. */
  readonly matches: readonly AstMatch[];
}

/** A file an `ast_edit` rewrites: its replacement count and the changed code. */
export interface AstEditFile {
  readonly path: string;
  readonly count: number | undefined;
  readonly diff: readonly DiffLine[];
}

/** A file of omp's preview of an `edit` (`tool_stream_update`, UI-055): its diff so far, or why it does not apply. */
export interface EditPreviewFile {
  readonly path: string;
  /** The path it moves to. */
  readonly rename: string | undefined;
  readonly diff: readonly DiffLine[] | undefined;
  readonly error: string | undefined;
  readonly language: string | undefined;
}

/**
 * An image of a tool result (`{ type: "image", data, mimeType }`, or `url` instead of `data` in a thread's topic,
 * DMN-1697): `src` loads it; `data` is its base64 bytes when the block carried them, else `""`.
 */
export interface ResultImage {
  readonly mime: string;
  readonly data: string;
  readonly src: string;
}

/** The `src` of an image block: its `url` (a thread's topic serves its images by reference, UI-1609), else its base64
 * `data` as a data URL; `undefined` for neither. */
export function imageSource(mime: string, data: string | undefined, url: string | undefined): string | undefined {
  if (url !== undefined && url !== "") return url;
  return data !== undefined && data !== "" ? `data:${mime};base64,${data}` : undefined;
}

/** A tool result reduced to what the cards read: its text, its images and its `details`. */
export interface ToolOutput {
  readonly text: string | undefined;
  readonly images: readonly ResultImage[];
  readonly details: Readonly<Record<string, unknown>>;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function records(value: unknown): readonly Readonly<Record<string, unknown>>[] {
  return list(value).filter(isRecord);
}

/**
 * The text parts, the image parts and the `details` of a tool result (`{ content: [{ type: "text", text }, { type:
 * "image", data, mimeType }], details }`, UI-472).
 */
export function toolOutput(value: unknown): ToolOutput | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const parts = records(value.content);
  const texts = parts.flatMap((part) => (part.type === "text" ? [str(part.text) ?? ""] : []));
  return {
    text: texts.length === 0 ? undefined : texts.join("\n"),
    images: parts.flatMap((part) => {
      const mime = str(part.mimeType) ?? "image/png";
      const src = part.type === "image" ? imageSource(mime, str(part.data), str(part.url)) : undefined;
      return src === undefined ? [] : [{ mime, data: str(part.data) ?? "", src }];
    }),
    details: isRecord(value.details) ? value.details : {},
  };
}

/** omp's notes on a URL read, each once: omp 19.4 may repeat a failure note it got from its reader. */
function fetchNotes(details: Readonly<Record<string, unknown>>): string[] {
  return [...new Set(list(details.notes).flatMap((note) => (typeof note === "string" ? [note] : [])))];
}

/**
 * Why a call that omp did not flag `isError` still failed: `web_search` reports engine failures in `details.error`,
 * a `read` of a URL that could not be fetched has `details.method` `failed`, an `lsp` call that failed has
 * `details.success` `false` and says why in its text (UI-052), even on the fallback card.
 */
export function quietFailure(name: string, output: ToolOutput | undefined): string | undefined {
  if (output === undefined) {
    return undefined;
  }
  const { details } = output;
  if (name === "web_search") {
    return str(details.error);
  }
  if (name === "read" && details.kind === "url" && details.method === "failed") {
    const notes = fetchNotes(details);
    return notes.join("\n") || text.fetchFailed;
  }
  if (name === "lsp" && details.success === false) {
    return output.text ?? text.failed;
  }
  return undefined;
}

/** A call of an omp tool run as a tool command (or an 18.x `xd://` device): the tool, its arguments and result. */
export interface DeviceCall {
  readonly name: string;
  /**
   * The validated arguments omp echoes (`details.toolCommands[0].args`, `details.xdev.args`), else the written JSON;
   * `undefined` while partial.
   */
  readonly args: Readonly<Record<string, unknown>> | undefined;
  /** The result with the tool's own details (the dispatch's `inner`). */
  readonly output: ToolOutput | undefined;
  /**
   * The tool command's own exit code (`details.toolCommands[0].exitCode`): non-zero fails the card even when the bash
   * call around it succeeded (`ast_grep … || true`); `undefined` for an `xd://` device.
   */
  readonly exitCode?: number | undefined;
}

/** `xd://<tool>`: a device's URL (`xd://<tool>/<topic>` is a doc topic, read only). */
const DEVICE_URL = /^xd:\/\/([\w.-]+)$/;

/**
 * The tool call a `bash` call or a `write` to `xd://<tool>` runs (UI-915); `undefined` for any other call.
 * omp 19 runs its discoverable tools (`lsp`, `ast_grep`, `ast_edit`, MCP tools, …) as commands in a `bash` call and
 * lists the dispatches in the result's `details.toolCommands`: a call whose result holds exactly one `execute` dispatch
 * is that tool's (several dispatches, help only or no details yet stay a bash card). omp 18.x mounted them as devices
 * the model wrote JSON arguments to; sessions recorded by it still replay so. `args` are the call's arguments, those
 * parsed so far while the model writes them (UI-054).
 */
export function deviceCall(name: string, args: unknown, output: ToolOutput | undefined): DeviceCall | undefined {
  if (name === "bash") {
    return commandCall(output);
  }
  if (name !== "write") {
    return undefined;
  }
  const path = isRecord(args) ? str(args.path) : undefined;
  const device = path === undefined ? undefined : DEVICE_URL.exec(path)?.[1];
  if (device === undefined) {
    return undefined;
  }
  const xdev = isRecord(output?.details.xdev) ? output.details.xdev : undefined;
  const echoed = isRecord(xdev?.args) ? xdev.args : undefined;
  return {
    name: device,
    args: echoed ?? writtenArguments(isRecord(args) ? str(args.content) : undefined),
    output: output === undefined ? undefined : { ...output, details: isRecord(xdev?.inner) ? xdev.inner : {} },
  };
}

/** The tool a `bash` result's single `execute` dispatch (`details.toolCommands`) ran. */
function commandCall(output: ToolOutput | undefined): DeviceCall | undefined {
  const dispatches = output === undefined ? [] : list(output.details.toolCommands);
  const dispatch = dispatches.length === 1 ? dispatches[0] : undefined;
  if (output === undefined || !isRecord(dispatch) || dispatch.mode !== "execute") {
    return undefined;
  }
  const tool = str(dispatch.tool);
  if (tool === undefined) {
    return undefined;
  }
  return {
    name: tool,
    args: isRecord(dispatch.args) ? dispatch.args : {},
    output: {
      ...output,
      text: output.text?.replace(EXIT_LINE, ""),
      details: isRecord(dispatch.inner) ? dispatch.inner : {},
    },
    exitCode: num(dispatch.exitCode),
  };
}

/** The line omp's `bash` adds to the output of a failed command (`[exit code 3]`): the bash call's, not the tool's. */
const EXIT_LINE = /\n*\[exit code -?\d+\]$/;

/** A device write's content as its JSON arguments object, if it is one. */
function writtenArguments(content: string | undefined): Readonly<Record<string, unknown>> | undefined {
  if (content === undefined) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** `path:50-80` (omp's selector syntax) split into the path and its selector. */
function splitSelector(path: string): { path: string; selector: string | undefined } {
  const match = /^(.*?):((?:raw:)?\d+(?:[-+]\d*)?(?:,\d+(?:[-+]\d*)?)*(?::raw)?)$/.exec(path);
  return match === null ? { path, selector: undefined } : { path: match[1] ?? path, selector: match[2] };
}

/** omp's edit diff (` 2|ctx`, `-4|old`, `+4|new`) as diff lines; other lines (`...`) become separators. */
export function ompDiffLines(diff: string): DiffLine[] {
  return numberedDiffLines(diff, /^([ +-])\s*(\d+)\|(.*)$/);
}

/** pi uses a single space (not a pipe) between the line number and its contents. */
function piEditDiffLines(diff: string): DiffLine[] {
  return numberedDiffLines(diff, /^([ +-])\s*(\d+) (.*)$/);
}

function numberedDiffLines(diff: string, linePattern: RegExp): DiffLine[] {
  if (diff === "") {
    return [];
  }
  return diff.split("\n").map((line): DiffLine => {
    const match = linePattern.exec(line);
    if (match === null) {
      return { kind: "hunk", text: line };
    }
    const number = Number(match[2]);
    const body = match[3] ?? "";
    switch (match[1]) {
      case "+":
        return { kind: "add", text: body, newLine: number };
      case "-":
        return { kind: "del", text: body, oldLine: number };
      default:
        return { kind: "context", text: body, newLine: number };
    }
  });
}

/** The file a hashline `edit` input targets: its first `[path#TAG]` header. */
function editPath(input: string | undefined): string | undefined {
  const match = input === undefined ? null : /^\[(.+?)#[0-9A-Za-z]{4}\]/m.exec(input);
  return match?.[1];
}

/**
 * The questions of an `ask` form in order: each `<fieldset>`'s `<legend>` and each `<label>` outside a fieldset, then
 * the question of each `<booldeck>` card (UI-075), as the form shows it.
 */
function askQuestions(html: string): string[] {
  const questions = [
    ...html.matchAll(/<fieldset\b[^>]*>([\s\S]*?)<\/fieldset>|<label\b[^>]*>([\s\S]*?)<\/label>/gi),
  ].map((match) => {
    const legend = match[1] === undefined ? undefined : /<legend[^>]*>([\s\S]*?)<\/legend>/i.exec(match[1])?.[1];
    return (legend ?? match[2] ?? "").replace(/<[^>]*>/g, "").trim();
  });
  const cards = /<booldeck\b/i.test(html) ? parseHtmlForm(html).cards.map(cardQuestion) : [];
  return [...questions, ...cards].filter((question) => question !== "");
}

/**
 * The arguments a specialized card shows outside its header's argument summary: its subject (command, path, query,
 * pattern) and the text of its body (a write's content, an edit's input, the questions of an ask's form, a mount's
 * code).
 */
const SHOWN_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  bash: ["command"],
  // Its card is a `bash` card showing the command; the header keeps only the job's `name`.
  job_start: ["command"],
  read: ["path"],
  edit: ["path", "input"],
  write: ["path", "content"],
  grep: ["pattern"],
  glob: ["path"],
  ast_grep: ["pat"],
  ast_edit: ["ops"],
  web_search: ["query"],
  ask: ["html"],
  omfp_card: ["widget", "code", "props", "title"],
  // Its summary is the method and its params (`calledMethod`).
  omfp_call: ["method", "params"],
  codemode: ["code"],
};

/** The arguments of a call of tool `name` its card shows elsewhere than the header's summary; `undefined` if none. */
export function shownArguments(name: string): readonly string[] | undefined {
  return Object.hasOwn(SHOWN_ARGUMENTS, name) ? SHOWN_ARGUMENTS[name] : undefined;
}

/** The params of an `omfp_call` of a method that the card shows outside its summary: a mount's (UI-695). */
const SHOWN_PARAMS: Readonly<Record<string, readonly string[]>> = {
  "views.mount": ["id", "widget", "code", "props"],
  "views.mount_update": ["id", "code", "props"],
};

/** An `omfp_call`'s method and params (those parsed so far, UI-054); `undefined` for another tool or no method yet. */
export function calledMethod(
  name: string,
  args: unknown,
): { method: string; params: Readonly<Record<string, unknown>>; shown: readonly string[] } | undefined {
  if (name !== "omfp_call" || !isRecord(args)) {
    return undefined;
  }
  const method = str(args.method)?.trim();
  if (method === undefined || method === "") {
    return undefined;
  }
  const shown = Object.hasOwn(SHOWN_PARAMS, method) ? (SHOWN_PARAMS[method] ?? []) : [];
  return { method, params: isRecord(args.params) ? args.params : {}, shown };
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * The specialized view of a call of tool `name`. `args` are its arguments (those parsed so far while the model writes
 * them, UI-054), `output` the result once it ended or the latest partial result while it runs, `succeeded` whether it
 * ended without an error (a `bash` that did so without an exit code in its details exited 0; an aborted one has none),
 * `job` the background job the call became (a `bash` then shows the job's output and exit code, a completed job exited
 * 0), `ended` whether the call ended (succeeded or failed), `preview` omp's latest `tool_stream_update` of a call not
 * ended (an `edit`'s diff preview, UI-055).
 */
/**
 * The file pi's `edit` changed, from its patch's `+++` header: the spelling it found (UI-050), which may differ from
 * the path the model gave (`a'b.txt` for `a’b.txt`, Unicode spaces).
 */
function patchPath(patch: unknown): string | undefined {
  if (typeof patch !== "string") return undefined;
  const header = /^\+\+\+ (.+)$/m.exec(patch)?.[1];
  if (header === undefined || !header.startsWith("file://")) return header;
  // pi names a `file:` URL's file by a URL too: the card opens its path.
  try {
    return decodeURIComponent(new URL(header).pathname);
  } catch {
    return undefined;
  }
}

export function toolView(
  name: string,
  args: unknown,
  output: ToolOutput | undefined,
  succeeded: boolean,
  job: BackgroundJob | null = null,
  ended = false,
  preview: unknown = null,
  allowed = false,
): ToolView {
  const input = isRecord(args) ? args : {};
  const details = output?.details ?? {};
  switch (name) {
    // `job_start` runs its `command` as a background job from the start: a `bash` card with its job.
    case "bash":
    case "job_start":
      return {
        kind: "bash",
        command: str(input.command) ?? "",
        cwd: str(input.cwd),
        ...(job === null
          ? {
              output: output?.text,
              exitCode: num(details.exitCode) ?? (succeeded && output !== undefined ? 0 : undefined),
              background: undefined,
            }
          : {
              output: job.output ?? undefined,
              exitCode: job.exit_code ?? (job.state === "completed" ? 0 : undefined),
              background: { jobId: job.job_id, state: job.state },
            }),
      };
    case "read": {
      const raw = str(input.path) ?? "";
      if (/^https?:\/\//i.test(raw) || details.kind === "url") {
        return {
          kind: "fetch",
          url: str(details.finalUrl) ?? str(details.url) ?? raw,
          content: output?.text,
          notes: fetchNotes(details),
        };
      }
      const { path, selector } = splitSelector(raw);
      const shown = isRecord(details.displayContent) ? details.displayContent : undefined;
      const numbers = list(shown?.lineNumbers).flatMap((line) => (typeof line === "number" ? [line] : []));
      const total = num(details.totalLines);
      const first = numbers[0];
      const last = numbers.at(-1);
      return {
        kind: "read",
        path,
        selector,
        range:
          selector ??
          (first !== undefined && last !== undefined && total !== undefined
            ? text.lines(first, last, total)
            : undefined),
        line: selector === undefined ? first : Number(/^(?:raw:)?(\d+)/.exec(selector)?.[1] ?? first),
        language: languageOfPath(path),
        content: str(shown?.text) ?? output?.text,
        directory: details.isDirectory === true,
      };
    }
    case "edit": {
      const edit = str(input.input);
      const files = editPreview(preview);
      const given = str(input.path);
      // A `local://` path reaches pi resolved: the card keeps the URI the model wrote. A name with a tab or a line
      // break cannot be told from the patch's header: the card keeps it as given too.
      const found =
        given?.startsWith("local://") || /[\t\n\r]/.test(given ?? "") ? undefined : patchPath(details.patch);
      const path = found ?? given ?? editPath(edit) ?? files[0]?.path;
      const diff = str(details.diff);
      return {
        kind: "edit",
        path,
        diff: diff ? (typeof details.patch === "string" ? piEditDiffLines(diff) : ompDiffLines(diff)) : undefined,
        preview: files,
        input: edit ?? (Array.isArray(input.edits) ? JSON.stringify(input.edits, null, 2) : undefined),
        language: path === undefined ? undefined : languageOfPath(path),
      };
    }
    case "write": {
      const path = str(input.path) ?? "";
      return { kind: "write", path, content: str(input.content), language: languageOfPath(path) };
    }
    case "grep":
    case "glob":
    case "ast_grep": {
      const fileMatches = records(details.fileMatches);
      const single = fileMatches.length === 1 ? str(fileMatches[0]?.path) : undefined;
      const found =
        name === "ast_grep"
          ? astMatches(str(details.displayContent) ?? output?.text ?? "", single)
          : new Map<string, AstMatch[]>();
      const files =
        fileMatches.length > 0
          ? fileMatches.map((file) => {
              const path = str(file.path) ?? "";
              return { path, count: num(file.count), matches: found.get(path) ?? [] };
            })
          : Array.isArray(details.files)
            ? list(details.files).flatMap((file) =>
                typeof file === "string" ? [{ path: file, count: undefined, matches: [] }] : [],
              )
            : undefined;
      const matches = num(details.matchCount);
      const fileCount = num(details.fileCount) ?? files?.length;
      return {
        kind: "search",
        query: str(name === "grep" ? input.pattern : name === "ast_grep" ? input.pat : input.path) ?? "",
        scope: name === "glob" ? str(details.scopePath) : str(input.path),
        files,
        total:
          fileCount === undefined
            ? undefined
            : matches === undefined
              ? plural(fileCount, "file", "files")
              : `${plural(matches, "match", "matches")} in ${plural(fileCount, "file", "files")}`,
        truncated: details.truncated === true || details.limitReached === true,
      };
    }
    case "ast_edit": {
      const ops = records(input.ops);
      const first = str(ops[0]?.pat) ?? "";
      const replacements = records(details.fileReplacements);
      const single = replacements.length === 1 ? str(replacements[0]?.path) : undefined;
      const diffs = astEditDiffs(str(details.displayContent) ?? "", single);
      const total = num(details.totalReplacements);
      const files = replacements.map((file) => {
        const path = str(file.path) ?? "";
        return { path, count: num(file.count), diff: diffs.get(path) ?? [] };
      });
      const touched = num(details.filesTouched) ?? files.length;
      return {
        kind: "ast_edit",
        pattern: ops.length > 1 ? text.morePatterns(first, ops.length - 1) : first,
        files,
        total:
          total === undefined
            ? undefined
            : `${plural(total, "replacement", "replacements")} in ${plural(touched, "file", "files")}`,
        applied: details.applied === true,
        truncated: details.limitReached === true,
      };
    }
    case "resolve": {
      const action = str(details.action) ?? "";
      const source = isRecord(details.sourceResultDetails) ? details.sourceResultDetails : {};
      return {
        kind: "resolve",
        action,
        label: str(details.label),
        reason: str(details.reason) ?? str(input.reason),
        files:
          action === "apply"
            ? records(source.fileReplacements).map((file) => ({
                path: str(file.path) ?? "",
                note: plural(num(file.count) ?? 0, "replacement", "replacements"),
              }))
            : [],
      };
    }
    case "todo": {
      const phases = records(details.phases);
      return {
        kind: "todo",
        op: str(input.op) ?? "",
        // Until omp answers, the tasks the call gives, as they are written (UI-054).
        phases:
          phases.length === 0 && !ended
            ? writtenTodo(input)
            : phases.map((phase) => ({
                name: str(phase.name) ?? "",
                tasks: records(phase.tasks).map((task) => ({
                  content: str(task.content) ?? "",
                  status: str(task.status) ?? "pending",
                })),
              })),
      };
    }
    case "web_search": {
      const response = isRecord(details.response) ? details.response : {};
      return {
        kind: "web_search",
        query: str(input.query) ?? "",
        links: records(response.sources).map((source) => ({
          title: str(source.title) ?? str(source.url) ?? "",
          url: str(source.url) ?? "",
          snippet: str(source.snippet) ?? "",
        })),
      };
    }
    case "ask": {
      const answers = records(details.answers);
      if (answers.length > 0) {
        return {
          kind: "ask",
          questions: answers.map((answer) => ({
            question: str(answer.question) ?? str(answer.name) ?? "",
            answer: str(answer.answer),
          })),
        };
      }
      return {
        kind: "ask",
        questions: askQuestions(str(input.html) ?? "").map((question) => ({ question, answer: undefined })),
      };
    }
    case "task":
      return { kind: "task", context: str(input.context), agents: subagents(input, details, ended) };
    case "omfp_card": {
      const widget = str(input.widget);
      const wait = input.wait === true;
      return {
        kind: "card",
        // A bare name means the workspace's `./widgets/<name>` (AGT-096).
        reference:
          widget === undefined || widget.includes(":") || widget.startsWith("./") ? widget : `./widgets/${widget}`,
        code: str(input.code),
        props: isRecord(input.props) ? input.props : {},
        title: str(input.title),
        wait,
        answer: cardAnswer(wait, ended, succeeded, output?.text),
        allowed,
      };
    }
    case "omfp_call": {
      // A mount shows its widget's code and props as a mount card does (UI-695); any other method stays generic.
      const called = calledMethod(name, input);
      if (called?.method !== "views.mount" && called?.method !== "views.mount_update") {
        return { kind: "generic" };
      }
      const params = called.params;
      return {
        kind: "mount",
        id: str(params.id) ?? "",
        reference: str(params.widget),
        code: str(params.code),
        props: isRecord(params.props) ? params.props : undefined,
      };
    }
    case "codemode":
      return { kind: "codemode", code: str(input.code) };
    default:
      return { kind: "generic" };
  }
}

/** The files of the latest `edit` preview (`{ files: [{ path, diff?, error?, rename? }], … }`, UI-055). */
function editPreview(preview: unknown): EditPreviewFile[] {
  return records(isRecord(preview) ? preview.files : undefined).flatMap((file) => {
    const path = str(file.path);
    const diff = str(file.diff);
    return path === undefined
      ? []
      : [
          {
            path,
            rename: str(file.rename),
            diff: diff ? (file.format === "pi" ? piEditDiffLines(diff) : ompDiffLines(diff)) : undefined,
            error: str(file.error),
            language: languageOfPath(path),
          },
        ];
  });
}

/** omp's phase of a `todo` list given without one. */
const UNNAMED_PHASE = "Tasks";

/**
 * The tasks a `todo` call's `init` or `append` gives, pending, by phase: its `list` of `{ phase, items }`, else its
 * flat `items` in `phase`, as omp reads them.
 */
function writtenTodo(input: Readonly<Record<string, unknown>>): TodoPhase[] {
  if (input.op !== "init" && input.op !== "append") {
    return [];
  }
  const tasks = (items: unknown): TodoTask[] =>
    list(items).flatMap((item) => (typeof item === "string" ? [{ content: item, status: "pending" }] : []));
  const phases = records(input.list);
  const given =
    phases.length > 0
      ? phases.map((phase) => ({ name: str(phase.phase) || UNNAMED_PHASE, tasks: tasks(phase.items) }))
      : [{ name: str(input.phase) || UNNAMED_PHASE, tasks: tasks(input.items) }];
  return given.filter((phase) => phase.tasks.length > 0);
}

const NO_ANSWER: CardAnswerView = { state: "none", value: undefined };

/**
 * The answer of an `omfp_card` call (UI-921): `waiting` while a `wait` call runs, `aborted` once it ended in an error,
 * else what its JSON text says (`{"status":"submitted","value":…}`, `cancelled`, `timeout`; `shown` is `none`).
 */
function cardAnswer(wait: boolean, ended: boolean, succeeded: boolean, answer: string | undefined): CardAnswerView {
  if (!ended) {
    return wait ? { state: "waiting", value: undefined } : NO_ANSWER;
  }
  if (!succeeded) {
    return { state: "aborted", value: undefined };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer ?? "");
  } catch {
    return NO_ANSWER;
  }
  const record: Readonly<Record<string, unknown>> = isRecord(parsed) ? parsed : {};
  switch (record.status) {
    case "submitted":
      return { state: "submitted", value: record.value };
    case "cancelled":
      return { state: "cancelled", value: undefined };
    case "timeout":
      return { state: "timeout", value: undefined };
    default:
      return NO_ANSWER;
  }
}

/**
 * The subagents of a `task` call: what it asked for, with omp's progress while it runs and the results once done. One
 * without a result once the call `ended` never ran to the end: `failed`, not `pending` (UI-406).
 */
function subagents(
  input: Readonly<Record<string, unknown>>,
  details: Readonly<Record<string, unknown>>,
  ended: boolean,
): SubagentRun[] {
  const progress = records(details.progress);
  const results = records(details.results);
  return records(input.tasks).map((task, index) => {
    const name = str(task.name) ?? String(index + 1);
    const result = results.find((entry) => entry.id === name);
    const live = progress.find((entry) => entry.id === name);
    const status = result !== undefined ? resultStatus(result) : ended ? "failed" : (str(live?.status) ?? "pending");
    const recentOutput = list(live?.recentOutput).flatMap((line) => (typeof line === "string" ? [line] : []));
    return {
      name,
      agent: str(task.agent) ?? "",
      task: str(task.task) ?? "",
      threadId: str(result?.threadId) ?? str(live?.threadId),
      status,
      activity: str(live?.currentToolIntent) ?? str(result?.lastIntent) ?? str(live?.lastIntent),
      tools: num(live?.toolCount) ?? list(live?.recentTools).length,
      output: str(result?.output) ?? recentOutput.at(-1),
      budget: subagentBudget(live, task),
      effort: str(live?.effort) ?? str(task.effort),
    };
  });
}

/** A subagent's requests against its budget: the daemon's progress, else none yet against the budget its item gave. */
function subagentBudget(
  live: Readonly<Record<string, unknown>> | undefined,
  task: Readonly<Record<string, unknown>>,
): SubagentRun["budget"] {
  const budget = num(live?.budget) ?? num(task.budget);
  return budget === undefined ? undefined : { requests: num(live?.requests) ?? 0, budget };
}

function resultStatus(result: Readonly<Record<string, unknown>>): string {
  if (result.aborted === true) {
    return "aborted";
  }
  const exitCode = num(result.exitCode);
  return exitCode === undefined || exitCode === 0 ? "completed" : "failed";
}

/** A path as the card shows it: in a top-level folder of the workspace (its prefix) or as given. */
export interface FolderPath {
  readonly folder: string | undefined;
  readonly path: string;
}

/**
 * `path` (absolute, or relative to the workspace folder, the agent's cwd) relative to the top-level folder of
 * `workspace` holding it, with that folder's name; relative to the workspace folder when no top-level folder holds it,
 * as given outside the workspace.
 */
export function folderPath(path: string, workspace: Pick<Workspace, "path" | "folders"> | undefined): FolderPath {
  if (workspace === undefined) {
    return { folder: undefined, path };
  }
  const root = workspace.path.replace(/\/+$/, "");
  const inside = path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path.startsWith("/") ? undefined : path;
  if (inside === undefined) {
    return { folder: undefined, path };
  }
  const relative = inside.replace(/^\.\//, "");
  const [first, ...rest] = relative.split("/");
  const folder = workspace.folders.find((candidate) => candidate.name === first);
  return folder !== undefined && rest.length > 0
    ? { folder: folder.name, path: rest.join("/") }
    : { folder: undefined, path: relative };
}
