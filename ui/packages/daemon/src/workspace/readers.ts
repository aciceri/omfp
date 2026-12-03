/**
 * File readers of init files and evals (`ctx.agents.reader`): what a declaration takes and the checks of it. A
 * thread's `read` of a local file whose name ends with a declared extension, optionally followed by `:<selector>`
 * (`archive.zip:dir/file.txt`, `db.sqlite:users`), goes through the kernel to the reader's code in the workspace host
 * (`workspace.file_read`, run by `uris.ts`'s `DeclaredReads` like a declared scheme's read: cancelled the same way, cut
 * at the same size); `read` with `raw: true` reads the file as pi does.
 */

import type { DeclaredReader, UriText } from "../contracts.ts";

/** What a reader's `read` receives besides the file's path. */
export interface FileReadCall {
  /** What the agent's path names inside the file, after the file and a `:`; absent for the file itself. */
  selector?: string;
  /** The agent's `offset` (1-based) and `limit`, for a reader that pages its answer itself (`paged: true`). */
  offset?: number;
  limit?: number;
  /** The thread whose agent reads. */
  threadId: string;
  /** The workspace's top-level folders (absolute paths). */
  folders: string[];
  /** Aborted when the agent's call is cancelled or the reader is disposed. */
  signal: AbortSignal;
}

/**
 * What a reader answers: the text (Markdown by default), or the text with its type and `paged: true` when the reader
 * applied `offset` and `limit` itself (the core then shows the text as it is instead of paging it by lines).
 */
export type ReaderAnswer = string | { text: string; contentType?: UriText["contentType"]; paged?: boolean };

/**
 * What `ctx.agents.reader(…)` takes: a name (a later reader of the same name shadows it), the description `read`
 * gives the model (what it shows and the selectors it takes), the file name endings it reads, and the code that reads
 * one file. A read that throws fails the agent's call with the error's message.
 */
export interface AgentReaderDefinition {
  name: string;
  description: string;
  extensions: string[];
  read(path: string, call: FileReadCall): ReaderAnswer | Promise<ReaderAnswer>;
}

/** A declared reader: what threads read of it, its code, and the controllers of its running reads. */
export interface AgentReader {
  declared: DeclaredReader;
  definition: AgentReaderDefinition;
  reads: Set<AbortController>;
}

/** A reader's name: a lowercase letter, then lowercase letters, digits, `_` and `-`, 64 at most. */
const NAME = /^[a-z][a-z0-9_-]{0,63}$/;

/** An extension: a dot, then letters, digits, `.`, `_`, `+` and `-` (`.zip`, `.tar.gz`). */
const EXTENSION = /^\.[a-z0-9][a-z0-9._+-]*$/;

/** Checks a declaration; throws a `TypeError` naming what is wrong. */
export function checkReader(definition: unknown): DeclaredReader {
  const given = definition as Partial<AgentReaderDefinition> | null;
  const name = typeof given === "object" && given !== null ? given.name : undefined;
  if (typeof name !== "string" || !NAME.test(name)) {
    throw new TypeError(`agents.reader(${String(name)}): the name is 1-64 lowercase letters, digits, _ and -`);
  }
  if (
    typeof given !== "object" ||
    given === null ||
    typeof given.description !== "string" ||
    typeof given.read !== "function" ||
    !Array.isArray(given.extensions)
  ) {
    throw new TypeError(
      `agents.reader(${name}): expected { name, description: string, extensions: string[], read(path, call) }`,
    );
  }
  const extensions = given.extensions.map((extension: unknown) =>
    typeof extension === "string" ? extension.toLowerCase() : extension,
  );
  const wrong = extensions.find((extension) => typeof extension !== "string" || !EXTENSION.test(extension));
  if (extensions.length === 0 || wrong !== undefined) {
    throw new TypeError(
      `agents.reader(${name}): extensions are one or more name endings with their dot, like ".zip" or ".tar.gz"` +
        (wrong === undefined ? "" : `, not ${JSON.stringify(wrong)}`),
    );
  }
  return { name, description: given.description, extensions: [...new Set(extensions as string[])] };
}
