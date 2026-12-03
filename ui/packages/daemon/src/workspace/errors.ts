/**
 * Turns what a workspace host catches (an init file's import or `apply`, an eval) into one readable message. Bun
 * reports parse errors as an `AggregateError` of `BuildMessage`s whose positions name the file, line and column.
 */

/** Where a build message points; `line` is 1-based. */
interface MessagePosition {
  file: string;
  line: number;
  column: number;
}

/** The message of `error`; `locate` renders the position of a build message (default `file:line:column`). */
export function describeError(error: unknown, locate: (position: MessagePosition) => string = defaultLocation): string {
  if (error instanceof AggregateError && error.errors.length > 0) {
    return error.errors.map((inner: unknown) => describeError(inner, locate)).join("\n");
  }
  if (isBuildMessage(error)) {
    return error.position ? `${locate(error.position)}: ${error.message}` : error.message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

function defaultLocation({ file, line, column }: MessagePosition): string {
  return `${file}:${line}:${column}`;
}

function isBuildMessage(error: unknown): error is BuildMessage | ResolveMessage {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error.name === "BuildMessage" || error.name === "ResolveMessage")
  );
}
