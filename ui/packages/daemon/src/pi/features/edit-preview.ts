/**
 * UI-055: the wrapped pi edit previews the snapshot its native execution reads in its mutation queue.
 * Pi 1.7.0's TUI preview helper reads the file itself. Use its private, pure building blocks instead, so
 * the preview needs no second disk read. Pi still owns validation, cancellation, writes and the final result.
 */

import { constants } from "node:fs";
import { access, lstat, readFile, writeFile } from "node:fs/promises";
import {
  createEditToolDefinition,
  type EditToolDetails,
  type EditToolInput,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

type Preview = { diff: string; firstChangedLine: number | undefined } | { error: string };

type Replacement = { matchIndex: number; matchLength: number; newText: string };

interface PreviewTools {
  stripBom(text: string): string;
  normalizeToLF(text: string): string;
  applyEditsToNormalizedContent(
    content: string,
    edits: EditToolInput["edits"],
    path: string,
  ): { baseContent: string; newContent: string; replacements: Replacement[] };
  generateEditDiff(path: string, base: string, next: string, replacements: Replacement[]): EditToolDetails;
}

let previewTools: Promise<PreviewTools> | undefined;

async function loadPreviewTools(): Promise<PreviewTools> {
  const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
  const [diff, text] = await Promise.all([
    import(new URL("./core/tools/edit-diff.js", entry).href),
    import(new URL("./utils/text.js", entry).href),
  ]);
  const { normalizeToLF, applyEditsToNormalizedContent, generateEditDiff } = diff;
  const { stripBom } = text;
  return { stripBom, normalizeToLF, applyEditsToNormalizedContent, generateEditDiff };
}

function editPreview(buffer: Buffer, { path, edits }: EditToolInput, tools: PreviewTools): Preview {
  try {
    const text = tools.stripBom(buffer.toString("utf-8"));
    const { baseContent, newContent, replacements } = tools.applyEditsToNormalizedContent(
      tools.normalizeToLF(text),
      edits,
      path,
    );
    const { diff, firstChangedLine } = tools.generateEditDiff(path, baseContent, newContent, replacements);
    // Keep the partial result's display diff, not the native result's full patch.
    return { diff, firstChangedLine };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** What `accessErrorText` of pi's edit shows for an entry that names nothing it can open (a dangling link), without the
 * `ENOENT` code that would send pi to the path's other spellings. */
const DANGLING = { toString: () => "Error code: ENOENT" };

export function previewingEdit(cwd: string) {
  // pi inherits the native result renderer for a built-in override that omits it (docs/extensions.md). The normal
  // result retains pi's exact details; only the partial carries our own details.
  const { renderResult: _renderResult, ...edit } = createEditToolDefinition(cwd);
  const tool: ToolDefinition<typeof edit.parameters, EditToolDetails | { editPreview: Preview } | undefined> = {
    ...edit,
    async execute(id, input, signal, onUpdate, ctx) {
      if (onUpdate === undefined || signal?.aborted) return edit.execute(id, input, signal, onUpdate, ctx);
      // Do not await before calling pi's edit: parallel calls must enter its per-file queue in their original order.
      // The read callback runs inside that queue after the native access check. Give pi the untouched buffer.
      const native = createEditToolDefinition(cwd, {
        operations: {
          // pi tries a path's other spellings when `access` rejects with ENOENT. As its own `lstat` probe, answer that
          // only when nothing is there: a dangling link named as written fails, with the text pi's own edit gives,
          // instead of editing another file. Other failures keep their code (`Error code: EACCES`).
          async access(path) {
            await lstat(path);
            await access(path, constants.R_OK | constants.W_OK).catch((error: unknown) => {
              if (error instanceof Error && "code" in error && error.code === "ENOENT") throw DANGLING;
              throw error;
            });
          },
          async readFile(path) {
            const buffer = await readFile(path);
            if (!signal?.aborted) {
              try {
                previewTools ??= loadPreviewTools();
                const tools = await previewTools;
                if (!signal?.aborted) {
                  onUpdate({ content: [], details: { editPreview: editPreview(buffer, input, tools) } });
                }
              } catch {
                // A preview failure (e.g. pi's private helpers moved) must not prevent the requested edit.
              }
            }
            return buffer;
          },
          writeFile: (path, content) => writeFile(path, content, "utf-8"),
        },
      });
      return native.execute(id, input, signal, onUpdate, ctx);
    },
  };
  return tool;
}
