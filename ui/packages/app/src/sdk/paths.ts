/**
 * The source for the kit's `PathField` (DMN-1464): directories on the daemon host (`fs.complete`), so paths complete on
 * the daemon's machine even when the browser is remote.
 */

import type { PathCompletion } from "@omfp/kit";
import { useMemo } from "react";
import { useCall } from "./hooks.ts";

export interface PathSources {
  readonly complete: (path: string) => Promise<readonly PathCompletion[]>;
}

/** `complete` for a `PathField`, stable while the client is. */
export function usePathSources(): PathSources {
  const call = useCall();
  return useMemo(() => ({ complete: async (path: string) => (await call("fs.complete", { path })).entries }), [call]);
}
