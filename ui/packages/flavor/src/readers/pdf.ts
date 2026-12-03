/**
 * The PDF reader: a PDF's text, page by page, extracted by pdf.js (`pdfjs-dist`, the kit's PDF viewer's library) in
 * the workspace host, without fonts, eval or a worker thread of its own. The file reads its first `maxPages` pages;
 * `<file>:<pages>` reads some (`3`, `2-5`, `4-`, `1,4-6`). A scanned page has no text: the answer says so. The
 * extensions, the largest file, the pages read at once and the time a read may take are options.
 */

import { readFile } from "node:fs/promises";
import type { FileReadCall, ReaderAnswer } from "../../../daemon/src/workspace/api.ts";
import { aborted, checkSize, deadline, numbersOf, selectorOf } from "./common.ts";

/** What the PDF reader takes. */
export interface PdfOptions {
  /** The extensions; `[".pdf"]` by default. */
  extensions?: string[];
  /** The largest file read, in bytes; 64 MiB by default. */
  maxBytes?: number;
  /** The most pages one read shows; 100 by default. */
  maxPages?: number;
  /** How long one read may take, in ms; 60 s by default. */
  timeoutMs?: number;
}

const DEFAULTS: Required<PdfOptions> = {
  extensions: [".pdf"],
  maxBytes: 64 * 1024 * 1024,
  maxPages: 100,
  timeoutMs: 60_000,
};

/** What `read` tells the model about PDF files. */
export const PDF_DESCRIPTION =
  "a PDF's text, page by page under `## Page <n>` headings; `<file>:<pages>` reads some (`3`, `2-5`, `4-`, `1,4-6`).";

/** A text item of pdf.js (marked content items have no `str`). */
interface TextItem {
  str?: string;
  hasEOL?: boolean;
}

/** The PDF reader's extensions and its `read`. */
export function pdfReader(options: PdfOptions = {}) {
  const settings = { ...DEFAULTS, ...options };
  return {
    extensions: settings.extensions,
    async read(path: string, call: FileReadCall): Promise<ReaderAnswer> {
      using read = deadline(call.signal, settings.timeoutMs, path);
      await checkSize(path, settings.maxBytes, "maxBytes");
      const data = new Uint8Array(await readFile(path));
      // Loaded on the first PDF read: pdf.js is large, and every workspace host loads the flavor.
      const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const task = getDocument({
        data,
        disableFontFace: true,
        useSystemFonts: false,
        stopAtErrors: false,
        verbosity: 0,
      });
      try {
        const document = await Promise.race([task.promise, aborted(read.signal)]);
        const count = document.numPages;
        const chosen =
          call.selector === undefined
            ? Array.from({ length: Math.min(count, settings.maxPages) }, (_, index) => index + 1)
            : numbersOf(call.selector, count, "page");
        const pages = chosen.slice(0, settings.maxPages);
        const parts = [`${path}: ${count} ${count === 1 ? "page" : "pages"}`];
        for (const number of pages) {
          const page = await Promise.race([document.getPage(number), aborted(read.signal)]);
          const content = await Promise.race([page.getTextContent(), aborted(read.signal)]);
          const text = (content.items as TextItem[])
            .map((item) => (item.str ?? "") + (item.hasEOL === true ? "\n" : ""))
            .join("")
            .trim();
          parts.push(`## Page ${number}\n\n${text === "" ? "(no text on this page: a scan or drawings)" : text}`);
        }
        if (pages.length < chosen.length) {
          const rest = selectorOf(chosen.slice(pages.length));
          parts.push(`[${pages.length} pages shown of ${chosen.length}: read \`${path}:${rest}\` for more]`);
        } else if (call.selector === undefined && count > pages.length) {
          parts.push(`[pages 1-${pages.length} of ${count}: read \`${path}:${pages.length + 1}-\` for more]`);
        }
        return { text: parts.join("\n\n"), contentType: "text/markdown" };
      } finally {
        await task.destroy();
      }
    },
  };
}
