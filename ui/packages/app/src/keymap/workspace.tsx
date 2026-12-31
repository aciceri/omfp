/**
 * The current workspace's keymap in the window (UI-210): the bindings its init files declare (`ctx.keys.bind`),
 * which the daemon pushes on the `views/<id>` topic (PRT-060), over the defaults and the daemon's `[keymap]`
 * entries.
 */

import type { ViewsState } from "@omfp/protocol";
import { useMemo } from "react";
import { type Binding, type InitBindings, type KeymapOverride, mergeBindings } from "./keymap.ts";

/** The window's bindings, live: `defaults` < `global` (`[keymap]`) < the bindings of `views`, the current
 * workspace's views topic (none while there is no current workspace or before its topic answers) < the init files'
 * (UI-262). */
export function useBindings(
  defaults: readonly Binding[],
  global: readonly KeymapOverride[],
  views: ViewsState | undefined,
  init: InitBindings,
  peer = false,
): readonly Binding[] {
  // Empty, asynchronously loaded layers must not rebuild the key handler and cancel an in-flight chord.
  const configured = useMemo(() => mergeBindings(defaults, global, "config"), [defaults, global]);
  const entries = views?.keymap;
  const workspace = useMemo(() => {
    const overrides = entries ?? [];
    return mergeBindings(configured, peer ? overrides.filter((entry) => !entry.fromUser) : overrides, "workspace");
  }, [configured, entries, peer]);
  const user = useMemo(() => mergeBindings(workspace, init.user, "init:user"), [workspace, init.user]);
  return useMemo(() => mergeBindings(user, init.workspace, "init:workspace"), [user, init.workspace]);
}
