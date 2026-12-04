/**
 * The declared tabs a window closed (UI-1130) as data: per workspace and view, each tab by the identity keys of its
 * node from the view's root, with the node as the init files declared it, its title and the widgets it holds. A tab the
 * code declares is only hidden in the window that closed it; it shows again with `:tabs-restore`, the tab bar's
 * restore button, `:view-reset`, a reveal of a widget it holds, or a `windows.run` of one of its widgets' commands
 * (UI-1131, UI-1132). Pure functions, unit tested.
 */

import { isObject, sameJson } from "../sdk/json.ts";

/** One declared tab this window closed. */
export interface HiddenTab {
  /** The identity keys of its node and its ancestors from the view's root (`keysAt`). */
  readonly keys: readonly string[];
  /** Its node as declared when it was closed (a `LayoutTree`): once the code declares another node there, it shows. */
  readonly node: unknown;
  /** What its tab showed. */
  readonly title: string;
  /** The widget references it holds. */
  readonly widgets: readonly string[];
}

/** The hidden tabs of each view, by {@link hiddenKey}. */
export type HiddenTabs = Readonly<Record<string, readonly HiddenTab[]>>;

export const NO_HIDDEN_TABS: HiddenTabs = {};

/** The key of a view's hidden tabs: its workspace and its id. */
export function hiddenKey(workspaceId: string, viewId: string): string {
  return `${workspaceId}/${viewId}`;
}

/** The hidden tabs of the view `key`. */
export function hiddenIn(all: HiddenTabs, key: string): readonly HiddenTab[] {
  return Object.hasOwn(all, key) ? (all[key] ?? []) : [];
}

/** The hidden tab of the view `key` whose node is `node` at `keys`, if any. */
export function hiddenAt(all: HiddenTabs, key: string, keys: readonly string[], node: unknown): HiddenTab | undefined {
  return hiddenIn(all, key).find((tab) => sameJson(tab.keys, keys) && sameJson(tab.node, node));
}

/** `all` with `tab` hidden in the view `key` (replacing one at the same keys). */
export function withHidden(all: HiddenTabs, key: string, tab: HiddenTab): HiddenTabs {
  const rest = hiddenIn(all, key).filter((entry) => !sameJson(entry.keys, tab.keys));
  return { ...all, [key]: [...rest, tab] };
}

/** `all` without the hidden tabs of the view `key` that `shows` picks; `all` itself when none goes. */
export function withShown(all: HiddenTabs, key: string, shows: (tab: HiddenTab) => boolean): HiddenTabs {
  const tabs = hiddenIn(all, key);
  const kept = tabs.filter((tab) => !shows(tab));
  if (kept.length === tabs.length) {
    return all;
  }
  const { [key]: _dropped, ...rest } = all;
  return kept.length === 0 ? rest : { ...rest, [key]: kept };
}

/** `all` without the hidden tabs of every view of `workspaceId` (`:view-reset`, UI-1131); `all` itself without any. */
export function withoutWorkspace(all: HiddenTabs, workspaceId: string): HiddenTabs {
  const prefix = `${workspaceId}/`;
  const keys = Object.keys(all).filter((key) => key.startsWith(prefix));
  if (keys.length === 0) {
    return all;
  }
  return Object.fromEntries(Object.entries(all).filter(([key]) => !key.startsWith(prefix)));
}

/**
 * The name a widget reference gives its commands' ids: the reference's last segment (`viewer` for `viewer`,
 * `./widgets/viewer` or `omfp:viewer`).
 */
function widgetName(reference: string): string {
  return reference.split(/[/:]/).at(-1) ?? reference;
}

/** Whether `commandId` is a command of the widget `reference` by name: `<name>.<…>` (`viewer.open`). */
export function namesCommand(reference: string, commandId: string): boolean {
  const name = widgetName(reference);
  return name !== "" && commandId.startsWith(`${name}.`);
}

function isHiddenTab(value: unknown): value is HiddenTab {
  return (
    isObject(value) &&
    Array.isArray(value.keys) &&
    value.keys.every((key) => typeof key === "string") &&
    "node" in value &&
    typeof value.title === "string" &&
    Array.isArray(value.widgets) &&
    value.widgets.every((widget) => typeof widget === "string")
  );
}

/** Decodes what `localStorage` holds; invalid entries are left out, anything else than an object is invalid. */
export function decodeHiddenTabs(stored: unknown): HiddenTabs | undefined {
  if (!isObject(stored)) {
    return undefined;
  }
  const decoded: Record<string, readonly HiddenTab[]> = {};
  for (const [key, tabs] of Object.entries(stored)) {
    const valid = Array.isArray(tabs) ? tabs.filter(isHiddenTab) : [];
    if (valid.length > 0) {
      decoded[key] = valid;
    }
  }
  return decoded;
}
