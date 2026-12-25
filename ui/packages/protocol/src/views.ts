/**
 * The reducer of a `views/<id>` topic (PRT-040), the one the daemon keeps the topic's state with and the client
 * follows it with.
 */

import type { ViewsEvent, ViewsState } from "./generated.ts";

/** Folds a `views/<id>` event into its state (PRT-040). */
export function applyViews(state: ViewsState, event: ViewsEvent): ViewsState {
  switch (event.kind) {
    case "views_manifest":
      return { ...state, manifest: event.manifest ?? null, declared: event.declared ?? null };
    case "views_widgets":
      return { ...state, widgets: event.widgets };
    case "views_methods":
      return { ...state, methods: event.methods };
    case "views_keymap":
      return {
        ...state,
        keymap: event.keymap,
        ...(event.palette && { palette: event.palette }),
        ...(event.overlay && { overlay: event.overlay }),
      };
    case "views_init":
      return { ...state, init: event.init ?? null };
    case "widget_stored": {
      const keys = { ...state.stored[event.instance] };
      if (event.value === null) delete keys[event.key];
      else keys[event.key] = event.value;
      const stored = { ...state.stored, [event.instance]: keys };
      if (Object.keys(keys).length === 0) delete stored[event.instance];
      return { ...state, stored };
    }
  }
}
