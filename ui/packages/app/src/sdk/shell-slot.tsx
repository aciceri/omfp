/**
 * A shell slot drawn inside a widget (UI-1250): the chat draws its `transcriptRail` slot this way. The window's frame
 * provides the renderer, which resolves the slot's widget (the workspace's `ctx.shell.slot`, else the user's init
 * file's) and needs the view slot: the SDK names it without importing it, so the SDK never depends on the views that
 * depend on it. With no renderer (outside a window) or an empty slot, nothing.
 */

import { type ComponentType, createContext, type ReactNode, useContext } from "react";

export interface ShellSlotProps {
  /** The slot's name (`transcriptRail`). */
  readonly slot: string;
}

/** The renderer of a shell slot inside a widget; the frame provides it. */
export const ShellSlotScope = createContext<ComponentType<ShellSlotProps> | undefined>(undefined);

/** Slot `slot`'s widget, drawn by the window's renderer; nothing when the slot is empty or outside a window. */
export function ShellSlot(props: ShellSlotProps): ReactNode {
  const Render = useContext(ShellSlotScope);
  return Render === undefined ? null : <Render {...props} />;
}
