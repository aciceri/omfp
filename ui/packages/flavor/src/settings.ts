/**
 * The flavor's look: omfp's own skin and palette, Crush and Synth (UI-120, UI-139), over the core's calm defaults
 * (Boring and Graphite); interrupted turns resumed without the user (`threads.autoResume`, DMN-1228, off in the
 * core); and one prewarmed thread worker (`threads.prewarm`, DMN-1447, off in the core). `ui` and `threads` settings come from the user's init file only: load the flavor there (from a workspace's
 * init file, pass `{ settings: false }`). A later `ctx.settings({ ui, threads })` of the user's own wins.
 */

import type { Context } from "../../daemon/src/workspace/api.ts";

/** The look `settings` declares by default. */
export const UI: { readonly skin: "crush"; readonly theme: "synth" } = { skin: "crush", theme: "synth" };

/** The `threads` settings `settings` declares by default. */
export const THREADS: { readonly autoResume: true; readonly prewarm: 1 } = { autoResume: true, prewarm: 1 };

/** Declares {@link UI} and {@link THREADS}. */
export function settings(ctx: Context): void {
  ctx.settings({ ui: { ...UI }, threads: { ...THREADS } });
}
