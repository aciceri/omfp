/**
 * The notebook reader: Jupyter notebooks (`.ipynb`) as Markdown, each cell under `## [<n>] <type>` with its source
 * (code fenced in the notebook's language) and its outputs summarized: text cut at `maxOutputChars`, errors as
 * `<name>: <value>`, images and other rich outputs named by type. `<file>:<cells>` reads some (`3`, `2-5`, `4-`,
 * `1,4-6`). The extensions, the largest file and the text kept of each output are options.
 */

import { readFile } from "node:fs/promises";
import type { FileReadCall, ReaderAnswer } from "../../../daemon/src/workspace/api.ts";
import { checkSize, numbersOf } from "./common.ts";

/** What the notebook reader takes. */
export interface NotebookOptions {
  /** The extensions; `[".ipynb"]` by default. */
  extensions?: string[];
  /** The largest file read, in bytes; 32 MiB by default. */
  maxBytes?: number;
  /** The characters of text kept of each output; 2000 by default, 0 names the outputs only. */
  maxOutputChars?: number;
}

const DEFAULTS: Required<NotebookOptions> = {
  extensions: [".ipynb"],
  maxBytes: 32 * 1024 * 1024,
  maxOutputChars: 2000,
};

/** What `read` tells the model about notebooks. */
export const NOTEBOOK_DESCRIPTION =
  "a Jupyter notebook: its cells as Markdown (`## [<n>] code`), outputs summarized; `<file>:<cells>` reads some " +
  "(`3`, `2-5`, `4-`, `1,4-6`).";

/** Text in a notebook: a string or its lines. */
type MultilineText = string | string[];

interface Output {
  output_type?: string;
  name?: string;
  text?: MultilineText;
  data?: Record<string, MultilineText | unknown>;
  ename?: string;
  evalue?: string;
}

interface Cell {
  cell_type?: string;
  source?: MultilineText;
  execution_count?: number | null;
  outputs?: Output[];
}

interface Notebook {
  cells?: Cell[];
  metadata?: { kernelspec?: { display_name?: string; language?: string }; language_info?: { name?: string } };
}

/** `text` as one string. */
function joined(text: unknown): string {
  if (Array.isArray(text)) return text.filter((line) => typeof line === "string").join("");
  return typeof text === "string" ? text : "";
}

/** The notebook reader's extensions and its `read`. */
export function notebookReader(options: NotebookOptions = {}) {
  const settings = { ...DEFAULTS, ...options };
  /** `text` cut at `maxOutputChars`, fenced. */
  const kept = (text: string): string => {
    const trimmed = text.replace(/\n+$/, "");
    if (settings.maxOutputChars === 0) return `(${trimmed.length} characters)`;
    const shown =
      trimmed.length > settings.maxOutputChars
        ? `${trimmed.slice(0, settings.maxOutputChars)}\n… [${trimmed.length - settings.maxOutputChars} more characters]`
        : trimmed;
    return `\`\`\`\n${shown}\n\`\`\``;
  };
  const output = (out: Output): string => {
    switch (out.output_type) {
      case "stream":
        return `Output (${out.name ?? "stream"}):\n${kept(joined(out.text))}`;
      case "error":
        return `Error: ${out.ename ?? "error"}: ${out.evalue ?? ""}`;
      case "execute_result":
      case "display_data": {
        const data = out.data ?? {};
        const types = Object.keys(data);
        const plain = data["text/plain"];
        const rich = types.filter((type) => type !== "text/plain");
        const named = rich.length === 0 ? "" : ` (${rich.join(", ")} not shown)`;
        const label = out.output_type === "execute_result" ? "Result" : "Display";
        return plain === undefined ? `${label}:${named || " (empty)"}` : `${label}${named}:\n${kept(joined(plain))}`;
      }
      default:
        return `Output of type ${out.output_type ?? "unknown"}`;
    }
  };
  return {
    extensions: settings.extensions,
    async read(path: string, call: FileReadCall): Promise<ReaderAnswer> {
      await checkSize(path, settings.maxBytes, "maxBytes");
      let notebook: Notebook;
      try {
        notebook = JSON.parse(await readFile(path, "utf8")) as Notebook;
      } catch (error) {
        throw new Error(`${path} is no notebook (${error instanceof Error ? error.message : String(error)})`);
      }
      const cells = Array.isArray(notebook.cells) ? notebook.cells : [];
      const language = notebook.metadata?.language_info?.name ?? notebook.metadata?.kernelspec?.language ?? "";
      const kernel = notebook.metadata?.kernelspec?.display_name;
      const chosen =
        call.selector === undefined
          ? cells.map((_, index) => index + 1)
          : numbersOf(call.selector, cells.length, "cell");
      const parts = [`# ${path}\n\n${kernel ?? (language || "notebook")}, ${cells.length} cells`];
      for (const number of chosen) {
        const cell = cells[number - 1] ?? {};
        const type = cell.cell_type ?? "unknown";
        const source = joined(cell.source).replace(/\n+$/, "");
        const run = typeof cell.execution_count === "number" ? ` · run ${cell.execution_count}` : "";
        const body = type === "code" ? `\`\`\`${language}\n${source}\n\`\`\`` : source;
        const outputs = (cell.outputs ?? []).map(output);
        parts.push([`## [${number}] ${type}${run}`, body, ...outputs].join("\n\n"));
      }
      return { text: parts.join("\n\n"), contentType: "text/markdown" };
    },
  };
}
