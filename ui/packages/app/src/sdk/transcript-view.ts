/**
 * What the transcript (`omfp:chat`) tells the widget of its `transcriptRail` slot (UI-1250): the conversation's outline,
 * the focused row and the search's matching rows, its scrolls and whether the user caused each, the row at the view's
 * top, and a way to scroll to a row for the user. The widget draws over the transcript's right edge, beside its
 * scrollbar, and reads all this with {@link useTranscriptView}; outside a transcript the hook answers `undefined`.
 */

import { createContext, useContext } from "react";
import type { OutlineEntry } from "../vm/transcript.ts";
import type { ScrollPosition } from "../vm/virtual.ts";

/** Hears each scroll of the transcript: where the view is, and whether the user moved it (`byUser`). */
export type TranscriptScrollListener = (position: ScrollPosition, byUser: boolean) => void;

export interface TranscriptView {
  readonly threadId: string;
  /** The message rows, in order (`transcriptOutline`). */
  readonly outline: readonly OutlineEntry[];
  /** How many rows the transcript has. */
  readonly rows: number;
  /** The focused row (`j`/`k`, UI-095). */
  readonly current: number | undefined;
  /** The rows matching the conversation search while it is open (UI-730). */
  readonly matches: readonly number[];
  /** Listens to the transcript's scrolls until the returned function is called. */
  subscribe(listener: TranscriptScrollListener): () => void;
  /** Where the view is now; `undefined` before it mounted. */
  position(): ScrollPosition | undefined;
  /** The row at the view's top (estimated for rows never rendered); `undefined` without rows. */
  topRow(): number | undefined;
  /**
   * Scrolls `row` to the view's top as the user's scroll: a move up unpins the view, the last row pins it (UI-042);
   * with `focus`, the row also becomes the focused one, as with `j`/`k`.
   */
  scrollToRow(row: number, focus: boolean): void;
}

/** The transcript's view for the widget of its rail slot; the transcript provides it. */
export const TranscriptViewScope = createContext<TranscriptView | undefined>(undefined);

/** The transcript this widget sits in, through its `transcriptRail` slot; `undefined` elsewhere. */
export function useTranscriptView(): TranscriptView | undefined {
  return useContext(TranscriptViewScope);
}
