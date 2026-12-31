/**
 * The modus a window is in (D-42, UI-1880..UI-1884): a way of working the user's init file declares, whose views and
 * keys lie over whatever workspace the window shows. It is the window's own, so two devices, or two windows of one,
 * work differently on the same threads and data. A reload keeps it, and a new window starts in the one last switched
 * to on this device.
 */

import type { Modus } from "@omfp/protocol";
import { parseView, type ResolvedView, type Views } from "../view/views.ts";
import { decodeViewChoices, NO_VIEW_CHOICES, type ViewChoices } from "../vm/view-choices.ts";
import type { OmfpHost } from "./host.tsx";
import { VIEW_CHOICES } from "./keys.ts";
import { type WindowKey, windowKey } from "./window-store.ts";

/** The window without a modus: the workspace's views and keys alone. */
export const GENERAL = "general";

/** The modus this window is in; {@link GENERAL} for none. One no longer declared shows as none until it is back. */
export const MODUS = windowKey<string>("modus", GENERAL);

/** The modus last switched to on this device, where a new window starts. */
export const LAST_MODUS = windowKey<string>("lastModus", GENERAL, (stored) =>
  typeof stored === "string" ? stored : undefined,
);

const NONE: readonly Modus[] = [];

/** The declared modi of `settings`, the same array while none is declared. */
export function modiOf(settings: { readonly modi?: readonly Modus[] | null }): readonly Modus[] {
  return settings.modi ?? NONE;
}

/** The id of a modus's view among the window's: its own namespace, so it never takes a workspace view's place. */
function viewId(modus: string, view: string): string {
  return `${modus}:${view}`;
}

/** The modus that owns the view `id`, by its form; `undefined` for a workspace's. */
function ownerOf(id: string): string | undefined {
  return /^([a-z0-9][a-z0-9-]*):/.exec(id)?.[1];
}

const resolved = new WeakMap<Modus, readonly ResolvedView[]>();

/** The views of `modus`, the same objects while its declaration is, so that a render does not remount them. */
function viewsOf(modus: Modus): readonly ResolvedView[] {
  const known = resolved.get(modus);
  if (known !== undefined) return known;
  const views = modus.views.flatMap(({ id, title, layout }): ResolvedView[] => {
    // The daemon refused invalid layouts with the init file.
    const view = parseView(viewId(modus.id, id), { title, layout });
    return view.ok ? [{ ...view.value, init: "user" }] : [];
  });
  resolved.set(modus, views);
  return views;
}

/**
 * `views` of the workspace in modus `active`: the modus's come first, and its first one is the default. The views of
 * any declared modus already among them came from the launch cache and make way for the current ones.
 */
export function withModus(views: Views, modi: readonly Modus[], active: Modus | undefined): Views {
  if (modi.length === 0) return views;
  const own = views.views.filter(({ id }) => !modi.some((modus) => modus.id === ownerOf(id)));
  const added = active === undefined ? [] : viewsOf(active);
  if (added.length === 0 && own.length === views.views.length) return views;
  const all = [...added, ...own];
  const fallback = own.some(({ id }) => id === views.defaultId) ? views.defaultId : all[0]?.id;
  return { ...views, views: all, defaultId: added[0]?.id ?? fallback ?? views.defaultId };
}

const CHOICES = new Map<string, WindowKey<ViewChoices>>();

/** Where the window keeps the views chosen per thread (UI-367) in its modus: each modus remembers its own. */
export function viewChoicesKey(modus: string): WindowKey<ViewChoices> {
  if (modus === GENERAL) return VIEW_CHOICES;
  let key = CHOICES.get(modus);
  if (key === undefined) {
    key = windowKey(`${VIEW_CHOICES.name}/${modus}`, NO_VIEW_CHOICES, decodeViewChoices);
    CHOICES.set(modus, key);
  }
  return key;
}

/** {@link viewChoicesKey} of the modus the window of `host` is in. */
export function currentViewChoices(host: OmfpHost): WindowKey<ViewChoices> {
  return viewChoicesKey(host.window.get(MODUS));
}

const SESSION_KEY = "omfp.windowModus";

/**
 * Puts a window that opens into its modus and remembers the switches made in it. `launch` (`#modus=`) wins, then what
 * this window was in before a reload, then the device's last. A view's app (`app`, its view's id) is in the modus that
 * owns the view and leaves what the other windows remember alone.
 */
export function openModus(
  host: OmfpHost,
  from: {
    readonly launch: string | undefined;
    readonly app: string | undefined;
    readonly session: Pick<Storage, "getItem" | "setItem">;
  },
): void {
  if (from.app !== undefined) {
    host.window.set(MODUS, ownerOf(from.app) ?? GENERAL);
    return;
  }
  const opened = from.launch ?? from.session.getItem(SESSION_KEY) ?? host.window.get(LAST_MODUS);
  host.window.set(MODUS, opened);
  from.session.setItem(SESSION_KEY, opened);
  host.window.subscribe(MODUS, () => {
    const modus = host.window.get(MODUS);
    from.session.setItem(SESSION_KEY, modus);
    host.window.set(LAST_MODUS, modus);
  });
}
