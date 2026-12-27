/** Shared door state for the frame (UI-1851, UI-1982): lets module loaders ask whether the origin wants a sign-in
 * and surface that single banner instead of broken widget or init errors. */

import { createContext, useContext } from "react";

/** What module loaders and the banner share with the frame's door. */
export interface DoorState {
  /** Whether a server before the daemon wants a sign-in; `false` also when nothing answers. */
  readonly signInNeeded: () => Promise<boolean>;
  /** Whether the frame already knows the origin wants a sign-in. */
  readonly expired: boolean;
  /** Tells the frame that the origin asked for a sign-in (even while an older WebSocket stays open). */
  readonly reportSignInNeeded: () => void;
}

export const DoorScope = createContext<DoorState | undefined>(undefined);

/** The frame's shared door state, or `undefined` when no door is installed. */
export function useDoor(): DoorState | undefined {
  return useContext(DoorScope);
}
