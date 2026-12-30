/** Browser startup chrome (UI-1602, UI-1603): bounded local layout hints, never a seed for the live protocol model. */

import { INDEX_TOPIC, viewsTopic, type WidgetInfo, type Workspace } from "@omfp/protocol";
import type { LayoutNode, LayoutTree } from "../view/layout.ts";
import { resolveViews, type Views } from "../view/views.ts";
import { type AppRoute, appPath, findWorkspace } from "../vm/launch.ts";
import type { Snapshot } from "./frame-store.ts";
import { isObject } from "./json.ts";
import type { KeyValueStorage } from "./window-store.ts";

type WorkspaceHint = Pick<Workspace, "id" | "name" | "path">;

interface Chrome {
  readonly workspace?: WorkspaceHint;
  readonly threadIds: readonly string[];
  readonly manifest: unknown;
  readonly widgets: WidgetInfo[];
  readonly userWidgets: WidgetInfo[];
  /** Offline-only service worker alias, never the daemon's live widgetBase. */
  readonly widgetAlias?: string;
}

interface Entry extends Chrome {
  readonly route: string | null;
}

const CACHE_KEY = "omfp.launchChrome/1";
const MAX_ENTRIES = 24;
const MAX_THREADS = 200;
const MAX_LENGTH = 512 * 1024;
const SHELL_SLOTS = ["left", "main", "modeLine", "phoneBar", "transcriptRail", "threadsFooter"] as const;

export function clearLaunchCache(storage: KeyValueStorage | undefined): void {
  try {
    storage?.setItem(CACHE_KEY, "[]");
  } catch {
    // A blocked or full localStorage must not affect login.
  }
}

export function indexLive(snapshot: Snapshot): boolean {
  return snapshot.topics.some((topic) => topic.topic === INDEX_TOPIC && topic.sync.kind === "live");
}

function widgetAlias(value: unknown): string | undefined {
  return typeof value === "string" && /^\/_omfp-offline\/widgets\/[a-f0-9]{64}$/.test(value) ? value : undefined;
}

function widgetHints(value: unknown): WidgetInfo[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!isObject(item)) return [];
    const { entry, name, source, version } = item;
    if (typeof name !== "string" || typeof version !== "string" || (source !== "user" && source !== "workspace")) {
      return [];
    }
    return [{ name, source, version, ...(entry === null || typeof entry === "string" ? { entry } : {}) }];
  });
}

/** Preserve only structural layout props, not opaque application data that may be passed to a widget. */
function chromeLayout(tree: LayoutTree): LayoutNode {
  const { id, title, instance, provides } = tree.props;
  const labels = typeof title === "string" ? { title } : {};
  if (tree.kind === "widget") {
    const props = {
      ...labels,
      ...(typeof instance === "string" ? { instance } : {}),
      ...(Array.isArray(provides)
        ? { provides: provides.filter((part) => part === "chat" || part === "interactions") }
        : {}),
    };
    return Object.keys(props).length === 0 ? tree.name : [tree.name, props];
  }
  return [
    tree.kind,
    {
      ...labels,
      ...(typeof id === "string" ? { id } : {}),
      ...(tree.props.sizes === undefined ? {} : { sizes: tree.props.sizes }),
    },
    ...tree.children.map(chromeLayout),
  ];
}

function read(storage: KeyValueStorage | undefined): readonly Entry[] {
  try {
    const raw = storage?.getItem(CACHE_KEY);
    if (raw == null || raw.length > MAX_LENGTH) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(0, MAX_ENTRIES).flatMap((value): Entry[] => {
      if (!isObject(value) || (value.route !== null && typeof value.route !== "string")) return [];
      const { workspace, manifest, route } = value;
      if (resolveViews(manifest).error !== undefined || !isObject(manifest)) return [];
      if (
        workspace !== undefined &&
        (!isObject(workspace) ||
          typeof workspace.id !== "string" ||
          typeof workspace.name !== "string" ||
          typeof workspace.path !== "string")
      )
        return [];
      const threads: unknown[] = Array.isArray(value.threadIds) ? value.threadIds : [];
      const alias = widgetAlias(value.widgetAlias);
      return [
        {
          route,
          ...(workspace === undefined
            ? {}
            : {
                workspace: {
                  id: workspace.id as string,
                  name: workspace.name as string,
                  path: workspace.path as string,
                },
              }),
          threadIds: threads.filter((id): id is string => typeof id === "string").slice(0, MAX_THREADS),
          manifest,
          widgets: widgetHints(value.widgets),
          userWidgets: widgetHints(value.userWidgets),
          ...(alias === undefined ? {} : { widgetAlias: alias }),
        },
      ];
    });
  } catch {
    return [];
  }
}

/** A storage snapshot for one window. Installed apps never fall back to another app's or the root's entry. */
export class LaunchCache {
  readonly #storage: KeyValueStorage;
  readonly #route: string | null;
  readonly #app: AppRoute | undefined;
  readonly #entries: readonly Entry[];
  #previous: readonly unknown[] | undefined;
  #lastSerialized: string | undefined;

  constructor(storage: KeyValueStorage, app?: AppRoute) {
    this.#storage = storage;
    this.#app = app;
    this.#route = app === undefined ? null : appPath(app, "");
    this.#entries = read(storage).filter((entry) => entry.route === this.#route);
  }

  workspace(wanted: string): string | undefined {
    return findWorkspace(
      this.#entries.flatMap((entry) => entry.workspace ?? []),
      wanted,
    )?.id;
  }

  thread(threadId: string): string | undefined {
    return this.#entries.find((entry) => entry.threadIds.includes(threadId))?.workspace?.id;
  }

  chrome(workspaceId: string | undefined): Chrome | undefined {
    return this.#entries.find((entry) => entry.workspace?.id === workspaceId);
  }

  remember(
    snapshot: Snapshot,
    workspaceId: string | undefined,
    views: Views,
    shell: Readonly<Record<string, string | undefined>>,
    widgetBaseAlias: string | undefined,
    selectedThread: string | undefined,
  ): void {
    if (snapshot.connection.kind !== "connected" || !indexLive(snapshot) || views.error !== undefined) return;
    const workspace = workspaceId === undefined ? undefined : snapshot.index.workspaces.get(workspaceId);
    // Do not remember a stand-in while the requested workspace or its custom views are still loading.
    const state = workspaceId === undefined ? undefined : snapshot.views.get(workspaceId);
    if (
      workspaceId !== undefined &&
      (workspace === undefined ||
        state === undefined ||
        !snapshot.topics.some((topic) => topic.topic === viewsTopic(workspaceId) && topic.sync.kind === "live"))
    )
      return;
    if (
      this.#app !== undefined &&
      findWorkspace(snapshot.index.workspaces.values(), this.#app.workspace)?.id !== workspace?.id
    )
      return;
    if (this.#app !== undefined && workspace === undefined) return;
    const alias = widgetAlias(widgetBaseAlias);
    const keys = [
      workspace?.id,
      workspace?.name,
      workspace?.path,
      workspace?.threadIds,
      views,
      shell,
      state?.widgets,
      snapshot.index.widgets,
      alias,
      selectedThread,
    ];
    if (keys.every((value, i) => value === this.#previous?.[i])) return;
    this.#previous = keys;
    const threadIds = (workspace?.threadIds ?? []).slice(-MAX_THREADS);
    if (
      selectedThread !== undefined &&
      !threadIds.includes(selectedThread) &&
      snapshot.index.threads.get(selectedThread)?.workspaceId === workspaceId
    ) {
      if (threadIds.length === MAX_THREADS) threadIds.shift();
      threadIds.push(selectedThread);
    }
    const entry: Entry = {
      route: this.#route,
      ...(workspace === undefined
        ? {}
        : { workspace: { id: workspace.id, name: workspace.name, path: workspace.path } }),
      threadIds,
      manifest: {
        default: views.defaultId,
        views: Object.fromEntries(
          views.views.map(({ id, title, tree }) => [id, { title, layout: chromeLayout(tree) }]),
        ),
        panels: Object.fromEntries(views.panels.map(({ id, tree }) => [id, chromeLayout(tree)])),
        shell: Object.fromEntries(SHELL_SLOTS.map((slot) => [slot, shell[slot]])),
      },
      widgets: widgetHints(state?.widgets),
      userWidgets: widgetHints(snapshot.index.widgets),
      ...(alias === undefined ? {} : { widgetAlias: alias }),
    };
    try {
      const serializedEntry = JSON.stringify(entry);
      if (serializedEntry === this.#lastSerialized || serializedEntry.length > MAX_LENGTH - 2) return;
      this.#lastSerialized = serializedEntry;
      const earlier = read(this.#storage).filter(
        (row) => row.route !== entry.route || (entry.route === null && row.workspace?.id !== workspaceId),
      );
      const next = [entry, ...earlier].slice(0, MAX_ENTRIES);
      while (next.length > 0) {
        const serialized = JSON.stringify(next);
        if (serialized.length <= MAX_LENGTH) {
          if (this.#storage.getItem(CACHE_KEY) !== serialized) this.#storage.setItem(CACHE_KEY, serialized);
          return;
        }
        next.pop();
      }
    } catch {
      // A blocked or full localStorage must not affect live use of the app.
    }
  }
}
