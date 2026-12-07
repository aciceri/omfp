/** Read-only shell placement and navigation services for the view switcher and phone controls (UI-1265). */

import { createContext, useContext } from "react";

/** The frame's resolved view list, including init transforms and live-change marks. */
export interface ShellViews {
  readonly views: readonly { readonly id: string; readonly title: string; readonly live?: string }[];
  readonly current: string | undefined;
  readonly onSelect: (id: string) => void;
}

export interface ShellViewControls extends ShellViews {
  /** The default switcher hides in command mode or in a view's standalone app. */
  readonly visible: boolean;
  readonly phone: boolean;
  readonly openPicker: () => void;
}

export type ShellArea = "threads" | "chat" | "side";

export interface PhoneAreas {
  readonly areas: readonly ShellArea[];
  readonly selected: ShellArea;
  readonly select: (area: ShellArea) => void;
  readonly openCommands: () => void;
}

export const ShellViewsScope = createContext<ShellViewControls | undefined>(undefined);
export const PhoneAreasScope = createContext<PhoneAreas | undefined>(undefined);

/** The switcher's inputs inside the `modeLine` slot; undefined elsewhere, including widget checks. */
export function useShellViews(): ShellViewControls | undefined {
  return useContext(ShellViewsScope);
}

/** The navigation controls inside the `phoneBar` slot; undefined elsewhere, including widget checks. */
export function usePhoneAreas(): PhoneAreas | undefined {
  return useContext(PhoneAreasScope);
}
