/** The built-in `omfp:*` widgets a view can hold, by reference (AGT-021): the core's header, chat and file viewer. The
 * frame renders the shell's own widgets (`omfp:threads`, `omfp:views`, `omfp:areas`) in the slots that name them
 * (UI-905); a flavor's widgets (`@omfp/flavor`'s terminal, jobs, todos, …) are workspace widgets an `omfp:<name>`
 * reference reaches (AGT-022), or the user's (the index's `widgets`) without a workspace that declares them (UI-1120). */

import type { WidgetComponent } from "../sdk/index.ts";
import {
  ChatWidget,
  ComposerWidget,
  InteractionsWidget,
  ThinkingWidget,
  TranscriptWidget,
} from "../widgets/chat/index.ts";
import { FileWidget } from "../widgets/file/index.ts";
import { HeaderWidget } from "../widgets/header/index.ts";
import { BUILTIN_PROVISIONS } from "./layout.ts";
import type { WidgetRegistry } from "./resolve.ts";

export const BUILTIN_WIDGETS: WidgetRegistry = new Map<string, WidgetComponent>([
  ["omfp:header", HeaderWidget],
  ["omfp:chat", ChatWidget],
  ["omfp:thinking", ThinkingWidget],
  ["omfp:transcript", TranscriptWidget],
  ["omfp:interactions", InteractionsWidget],
  ["omfp:composer", ComposerWidget],
  ["omfp:file", FileWidget],
]);

/** The built-ins that render the selected thread's pending interactions (those providing `interactions`, UI-906);
 * without one of them in the view (a workspace override, or a widget only declaring it, does not count), the frame's
 * safety net does (AGT-015). */
export const INTERACTION_WIDGETS: readonly string[] = Object.entries(BUILTIN_PROVISIONS)
  .filter(([, provisions]) => provisions.includes("interactions"))
  .map(([reference]) => reference);
