/**
 * The flavor's layout: the default view (the header over the `main` tabs with the conversation, and the `side` tabs
 * holding the empty canvas for the agent to fill, UI-1000) and the shell's slots: the threads column (`omfp:threads`,
 * UI-100), the mode line's view tabs (`omfp:views`, UI-301), the phone's bar of areas (`omfp:areas`, UI-204) and the
 * chat's rail of the user's messages (`omfp:rail`, UI-1251).
 * Declared from the user's init file, the slots reach every window (`Settings.shell`), before any workspace exists.
 */

import { fileURLToPath } from "node:url";
import type { Context, LayoutNode } from "@omfp/daemon/workspace";

/** The slots the flavor fills, by name. */
export type SlotName = "left" | "modeLine" | "phoneBar" | "main" | "transcriptRail";

/** What `layout` takes: the default view (`false`: none) and the slots (`false` leaves one empty). */
export interface LayoutOptions {
  /** The default view's layout; {@link DEFAULT_LAYOUT} by default. */
  view?: LayoutNode | false;
  /** The default view's title; `Default` by default. */
  title?: string;
  /** Widget references by slot over {@link SLOTS}; `false` leaves the slot empty. */
  slots?: Partial<Record<SlotName, string | false>>;
}

/** The flavor's default view: the header over the chat, the canvas on the side. */
export const DEFAULT_LAYOUT: LayoutNode = [
  "row",
  { sizes: [3, 1] },
  ["col", {}, "omfp:header", ["tabs", { id: "main" }, "omfp:chat"]],
  ["tabs", { id: "side" }, "omfp:canvas"],
];

/** The slots the flavor fills by default. */
export const SLOTS: Readonly<Partial<Record<SlotName, string>>> = {
  left: "omfp:threads",
  modeLine: "omfp:views",
  phoneBar: "omfp:areas",
  transcriptRail: "omfp:rail",
};

/** Layout-owned modules: independent of the ready `widgets` part and its exclusions. */
export const SHELL_WIDGETS = {
  views: "views/index.tsx",
  areas: "areas/index.tsx",
  remotes: "remotes/index.tsx",
} as const;

export function shellWidgetEntry(name: keyof typeof SHELL_WIDGETS): string {
  return fileURLToPath(new URL(`./widgets/${SHELL_WIDGETS[name]}`, import.meta.url));
}

/** Declares the default view and fills the slots. */
export function layout(ctx: Context, options: LayoutOptions = {}): void {
  const view = options.view ?? DEFAULT_LAYOUT;
  if (view !== false) ctx.views.define("default", { title: options.title ?? "Default", layout: view });
  const slots: Partial<Record<SlotName, string | false>> = { ...SLOTS, ...options.slots };
  if (slots.modeLine === "omfp:views") ctx.widgets.define("views", shellWidgetEntry("views"));
  if (slots.phoneBar === "omfp:areas") ctx.widgets.define("areas", shellWidgetEntry("areas"));
  for (const [name, reference] of Object.entries(slots)) {
    if (typeof reference === "string") ctx.shell.slot(name, reference);
  }
}
