/**
 * URI schemes of init files and evals (`ctx.agents.uri`): what a declaration takes, the schemes it may not take, and
 * the reads of the declared schemes. A thread's `read` sends a `<scheme>://…` path of a scheme its workspace declares
 * through the kernel (`workspace.uri_read`): the bare `<scheme>://` goes to the scheme's `list` when it has one, every
 * other URI to its `read`. A read ends early when cancelled (`workspace.uri_cancel`, the agent's call aborted) or when
 * its scheme is disposed, by aborting its signal. Reads are read-only, so no approval is asked; the core pages their
 * text by lines like `omfp://`.
 */

import type { DeclaredUri, UriCancel, UriRead, UriText } from "../contracts.ts";
import { RpcFailure } from "../rpc.ts";
import { describeError } from "./errors.ts";
import type { Declarations } from "./registry.ts";

/** What a scheme's `read` and `list` receive besides the URI. */
export interface UriReadCall {
  /** The thread whose agent reads. */
  threadId: string;
  /** The workspace's top-level folders (absolute paths), e.g. to find their git remotes. */
  folders: string[];
  /** Aborted when the agent's call is cancelled or the scheme is disposed. */
  signal: AbortSignal;
}

/** What a read answers: the text (Markdown by default), or the text with its type. */
export type UriAnswer = string | { text: string; contentType?: UriText["contentType"] };

/**
 * What `ctx.agents.uri(scheme, …)` takes: the description `read` gives the model (what the URIs look like and hold),
 * the code that reads one URI, and optionally the code that answers the bare `<scheme>://` (a listing). A read that
 * throws fails the agent's call with the error's message.
 */
export interface AgentUriDefinition {
  description: string;
  read(uri: string, call: UriReadCall): UriAnswer | Promise<UriAnswer>;
  list?(call: UriReadCall): UriAnswer | Promise<UriAnswer>;
}

/** A declared scheme: what threads read of it, its code, and the controllers of its running reads. */
export interface AgentUri {
  declared: DeclaredUri;
  definition: AgentUriDefinition;
  reads: Set<AbortController>;
}

/** Schemes the core serves itself, and `file`, which `read` takes as a path: no declaration takes them. */
export const RESERVED_SCHEMES: Readonly<Record<string, true>> = {
  local: true,
  omfp: true,
  thread: true,
  job: true,
  file: true,
};

/** A scheme: a letter, then letters, digits, `+`, `-` and `.` (RFC 3986), lowercase. */
const SCHEME = /^[a-z][a-z0-9+.-]*$/;

/** The longest text a read answers, in characters; a longer one is cut with a note. */
export const MAX_URI_TEXT = 4 * 1024 * 1024;

/** How many cancels of reads not started yet are kept. */
const EARLY_CANCELS = 256;

/** Checks a declaration; throws a `TypeError` naming what is wrong. */
export function checkUri(scheme: unknown, definition: unknown): DeclaredUri {
  if (typeof scheme !== "string" || !SCHEME.test(scheme)) {
    throw new TypeError(`agents.uri(${String(scheme)}): the scheme is lowercase letters, digits, +, - and ., no ://`);
  }
  if (RESERVED_SCHEMES[scheme]) throw new TypeError(`agents.uri(${scheme}): ${scheme}:// is omfp's own`);
  const given = definition as Partial<AgentUriDefinition> | null;
  if (
    typeof given !== "object" ||
    given === null ||
    typeof given.description !== "string" ||
    typeof given.read !== "function" ||
    (given.list !== undefined && typeof given.list !== "function")
  ) {
    throw new TypeError(`agents.uri(${scheme}): expected { description: string, read(uri, call), list?(call) }`);
  }
  return { scheme, description: given.description };
}

/** `answer` as `UriText`, cut at `MAX_URI_TEXT`; a string naming what is wrong for anything else. */
function uriText(answer: unknown): UriText | string {
  const value = typeof answer === "string" ? { text: answer } : answer;
  if (typeof value !== "object" || value === null || !("text" in value) || typeof value.text !== "string") {
    return "expected a string or { text, contentType? }";
  }
  const contentType = "contentType" in value ? value.contentType : undefined;
  const type = CONTENT_TYPES.find((known) => known === contentType);
  if (contentType !== undefined && type === undefined) {
    return "contentType is text/markdown, application/json or text/plain";
  }
  const text = value.text;
  const cut =
    text.length > MAX_URI_TEXT
      ? `${text.slice(0, MAX_URI_TEXT)}\n\n[cut at ${MAX_URI_TEXT} characters of ${text.length}]`
      : text;
  return { text: cut, contentType: type ?? "text/markdown" };
}

const CONTENT_TYPES: readonly UriText["contentType"][] = ["text/markdown", "application/json", "text/plain"];

/** The reads of declared schemes. */
export class UriReads {
  private readonly running = new Map<string, AbortController>();
  /** Cancels of reads not started yet: the kernel sends a cancel as soon as the agent's call is aborted. */
  private readonly early = new Set<string>();

  constructor(private readonly declarations: Declarations) {}

  /** Reads `uri` with its scheme's code as read `readId`. */
  async read({ readId, uri, threadId, folders }: UriRead): Promise<UriText> {
    const scheme = uri.slice(0, Math.max(0, uri.indexOf("://")));
    const declared = this.declarations.uris.get(scheme)?.value;
    if (declared === undefined) throw new RpcFailure("not_found", `no URI scheme ${scheme}://`);
    if (this.running.has(readId)) throw new RpcFailure("conflict", `read ${readId} is already running`);
    if (this.early.delete(readId)) throw new RpcFailure("aborted", `reading ${uri} was cancelled`);
    const controller = new AbortController();
    const { promise: aborted, reject } = Promise.withResolvers<never>();
    controller.signal.addEventListener(
      "abort",
      () => reject(new RpcFailure("aborted", `reading ${uri} was cancelled`)),
      {
        once: true,
      },
    );
    this.running.set(readId, controller);
    declared.reads.add(controller);
    const call: UriReadCall = { threadId, folders, signal: controller.signal };
    const { list, read } = declared.definition;
    const reading = Promise.resolve()
      .then(() => (uri === `${scheme}://` && list !== undefined ? list(call) : read(uri, call)))
      .then(
        (value) => {
          const text = uriText(value);
          if (typeof text === "string") throw new RpcFailure("read_failed", `${scheme}:// answered: ${text}`);
          return text;
        },
        (error: unknown) => {
          throw new RpcFailure("read_failed", describeError(error));
        },
      );
    try {
      return await Promise.race([reading, aborted]);
    } finally {
      this.running.delete(readId);
      declared.reads.delete(controller);
      reading.catch(() => {});
    }
  }

  /** Aborts read `readId`; a read that has not started yet is aborted when it does. */
  cancel({ readId }: UriCancel): null {
    const controller = this.running.get(readId);
    if (controller !== undefined) {
      controller.abort();
      return null;
    }
    this.early.add(readId);
    if (this.early.size > EARLY_CANCELS) this.early.delete(this.early.values().next().value as string);
    return null;
  }
}
