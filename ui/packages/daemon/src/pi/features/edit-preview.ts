/**
 * UI-055: the wrapped pi edit emits its read-only preview as a partial result before delegating the actual edit.
 * pi 1.7.0 computes this in its TUI's edit renderer, not its SDK's execution events. Keep the pinned, private
 * helper behind this adapter until pi exposes it; a missing or failed preview never replaces the tool execution.
 */

import { constants } from "node:fs";
import { access, readFile, stat, writeFile } from "node:fs/promises";
import {
  createEditToolDefinition,
  type EditToolDetails,
  type EditToolInput,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

type Preview = { diff: string } | { error: string };

interface PreviewTools {
  computeEditsDiff(path: string, edits: EditToolInput["edits"], cwd: string): Promise<Preview>;
  resolveToCwd(path: string, cwd: string): string;
}

let previewTools: Promise<PreviewTools> | undefined;

async function loadPreviewTools(): Promise<PreviewTools> {
  const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
  const [diff, paths] = await Promise.all([
    import(new URL("./core/tools/edit-diff.js", entry).href),
    import(new URL("./core/tools/path-utils.js", entry).href),
  ]);
  return { computeEditsDiff: diff.computeEditsDiff, resolveToCwd: paths.resolveToCwd };
}

/** The same dry preview as pi's TUI for complete arguments. Never reads from a known non-regular file. */
export async function editPreview(
  input: EditToolInput,
  cwd: string,
  signal?: AbortSignal,
): Promise<Preview | undefined> {
  if (signal?.aborted) return undefined;
  previewTools ??= loadPreviewTools();
  const { computeEditsDiff, resolveToCwd } = await previewTools;
  if (signal?.aborted) return undefined;
  const file = await stat(resolveToCwd(input.path, cwd)).catch(() => undefined);
  if (signal?.aborted || file?.isFile() !== true) return undefined;
  return computeEditsDiff(input.path, input.edits, cwd);
}

export function previewingEdit(cwd: string) {
  // pi inherits the native result renderer for a built-in override that omits it (docs/extensions.md). The normal
  // result retains pi's exact details; only the partial carries our own details.
  const { renderResult: _renderResult, ...edit } = createEditToolDefinition(cwd);
  const tool: ToolDefinition<typeof edit.parameters, EditToolDetails | { editPreview: Preview } | undefined> = {
    ...edit,
    async execute(id, input, signal, onUpdate, ctx) {
      if (onUpdate === undefined || signal?.aborted) return edit.execute(id, input, signal, onUpdate, ctx);
      // Do not await before calling pi's edit: parallel calls must enter its per-file queue in their original order.
      // The access callback runs inside that queue. Delegate all real file operations to the same functions as pi
      // 1.7.0's default local operations; the separate preview only reads and cannot provide bytes to the writer.
      const native = createEditToolDefinition(cwd, {
        operations: {
          async access(path) {
            // Access errors go straight back to pi; a file pi cannot edit must not be read for preview.
            await access(path, constants.R_OK | constants.W_OK);
            try {
              const preview = await editPreview(input, ctx?.cwd || cwd, signal);
              if (preview !== undefined && !signal?.aborted) {
                onUpdate({ content: [], details: { editPreview: preview } });
              }
            } catch {
              // A preview failure (e.g. pi's private helper moved) must not prevent the requested edit.
            }
          },
          readFile: (path) => readFile(path),
          writeFile: (path, content) => writeFile(path, content, "utf-8"),
        },
      });
      return native.execute(id, input, signal, onUpdate, ctx);
    },
  };
  return tool;
}
