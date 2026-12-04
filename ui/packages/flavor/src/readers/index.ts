/**
 * The flavor's file readers for agents' `read` (`ctx.agents.reader`): archives (`archive.ts`), SQLite databases
 * (`sqlite.ts`), JSON and JSON Lines through jq (`json.ts`), PDF text (`pdf.ts`) and Jupyter notebooks
 * (`notebook.ts`). Each is an option of the `readers` part: `false` leaves it out, an object configures it (its
 * extensions, sizes and time limits). A reader declared later under the same name (`archive`, `sqlite`, `json`, `pdf`,
 * `notebook`) replaces the flavor's.
 */

import type { AgentReaderDefinition, Context } from "../../../daemon/src/workspace/api.ts";
import { ARCHIVE_DESCRIPTION, type ArchiveOptions, archiveReader } from "./archive.ts";
import { JSON_DESCRIPTION, type JsonOptions, jsonReader } from "./json.ts";
import { NOTEBOOK_DESCRIPTION, type NotebookOptions, notebookReader } from "./notebook.ts";
import { PDF_DESCRIPTION, type PdfOptions, pdfReader } from "./pdf.ts";
import { SQLITE_DESCRIPTION, type SqliteOptions, sqliteReader } from "./sqlite.ts";

export type { ArchiveOptions, JsonOptions, NotebookOptions, PdfOptions, SqliteOptions };

/** What `readers` takes: one option per reader; `false` leaves it out. */
export interface ReadersOptions {
  archive?: boolean | ArchiveOptions;
  sqlite?: boolean | SqliteOptions;
  json?: boolean | JsonOptions;
  pdf?: boolean | PdfOptions;
  notebook?: boolean | NotebookOptions;
}

/** A reader's options: `undefined` and `true` its defaults, an object those, `false` off. */
function optionsOf<T extends object>(value: boolean | T | undefined): T | undefined {
  if (value === false) return undefined;
  return value === true || value === undefined ? ({} as T) : value;
}

/** Declares the readers `options` leaves in. */
export function readers(ctx: Context, options: ReadersOptions = {}): void {
  const declare = <T extends object>(
    name: string,
    description: string,
    value: boolean | T | undefined,
    make: (options: T) => Pick<AgentReaderDefinition, "extensions" | "read">,
  ) => {
    const given = optionsOf(value);
    if (given !== undefined) ctx.agents.reader({ name, description, ...make(given) });
  };
  declare("archive", ARCHIVE_DESCRIPTION, options.archive, archiveReader);
  declare("sqlite", SQLITE_DESCRIPTION, options.sqlite, sqliteReader);
  declare("json", JSON_DESCRIPTION, options.json, jsonReader);
  declare("pdf", PDF_DESCRIPTION, options.pdf, pdfReader);
  declare("notebook", NOTEBOOK_DESCRIPTION, options.notebook, notebookReader);
}
