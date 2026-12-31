/**
 * What a window opens on, from its address bar (`omfp desktop --thread/--workspace/--view/--prompt`, UI-214, UI-218):
 * `#thread=<id>` an existing thread; `#workspace=<id, name or folder>` the draft thread of a workspace, with
 * `#prompt=<text>` in its composer; `#view=<id>` the view shown with either; `#modus=<id>` the window's modus
 * (UI-1884). Read once, then removed from the address
 * bar (`history.replaceState`) so a reload keeps the window's own selection. A view installed as an app has its own
 * path instead, `/app/<workspace>/<view>` (UI-1008), which stays: every load of the app opens on it. Pure functions,
 * unit tested.
 */

import type { Workspace } from "@omfp/protocol";
import { viewAppMode } from "../../index-html.ts";
import { fragmentParameters } from "./token.ts";

export interface Launch {
  readonly thread?: string;
  readonly workspace?: string;
  readonly view?: string;
  readonly prompt?: string;
  /** The modus the window opens in (UI-1884). */
  readonly modus?: string;
}

const KEYS = ["thread", "workspace", "view", "prompt", "modus"] as const;
type Key = (typeof KEYS)[number];

function launchKey(parameter: string): Key | undefined {
  return KEYS.find((key) => parameter.startsWith(`${key}=`));
}

/** The decoded value of `parameter` (`key=value`); `undefined` when empty or malformed. `prompt` keeps its spaces. */
function launchValue(key: Key, parameter: string): string | undefined {
  let value: string;
  try {
    value = decodeURIComponent(parameter.slice(key.length + 1));
  } catch {
    return undefined;
  }
  if (key !== "prompt") {
    value = value.trim();
  }
  return value.trim() === "" ? undefined : value;
}

/** Reads and removes the launch parameters of the address bar; `undefined` when it has none. */
export function takeLaunch(page: {
  readonly location: Pick<Location, "hash" | "pathname" | "search">;
  readonly history: Pick<History, "replaceState">;
}): Launch | undefined {
  const { location } = page;
  const all = fragmentParameters(location.hash);
  const rest = all.filter((parameter) => launchKey(parameter) === undefined);
  if (rest.length === all.length) {
    return undefined;
  }
  page.history.replaceState(
    null,
    "",
    `${location.pathname}${location.search}${rest.length === 0 ? "" : `#${rest.join("&")}`}`,
  );
  const launch: { -readonly [key in Key]?: string } = {};
  for (const parameter of all) {
    const key = launchKey(parameter);
    const value = key === undefined ? undefined : launchValue(key, parameter);
    if (key !== undefined && value !== undefined) {
      launch[key] = value;
    }
  }
  return launch;
}

/**
 * A view installed as an app (UI-1008): its workspace (id, name or folder, as `#workspace=`) and its view's id; `full`
 * (`?full=1`, UI-1021) keeps the whole window around it.
 */
export interface AppRoute {
  readonly workspace: string;
  readonly view: string;
  readonly full?: true;
  readonly standalone?: true;
}

const APP_PREFIX = "/app/";

/**
 * The app `pathname` names: `/app/<workspace>/<view>`, a trailing `/` allowed, its segments percent-encoded; `search`
 * with `full=1` makes it a full app.
 */
export function appRoute(pathname: string, search = ""): AppRoute | undefined {
  if (!pathname.startsWith(APP_PREFIX)) {
    return undefined;
  }
  const segments = pathname.slice(APP_PREFIX.length).replace(/\/$/, "").split("/");
  if (segments.length !== 2) {
    return undefined;
  }
  try {
    const [workspace = "", view = ""] = segments.map((segment) => decodeURIComponent(segment).trim());
    if (workspace === "" || view === "") {
      return undefined;
    }
    const mode = viewAppMode(new URLSearchParams(search));
    if (mode === "standalone") return { workspace, view, standalone: true };
    return mode === "full" ? { workspace, view, full: true } : { workspace, view };
  } catch {
    return undefined;
  }
}

/** The path of a view's app (UI-1010, UI-1021), its title as `name`, the installed app's name. */
export function appPath(route: AppRoute, name: string): string {
  const path = `${APP_PREFIX}${encodeURIComponent(route.workspace)}/${encodeURIComponent(route.view)}`;
  const query = new URLSearchParams(
    route.standalone === true ? { name, standalone: "1" } : route.full === true ? { name, full: "1" } : { name },
  );
  return `${path}?${query.toString()}`;
}

/**
 * The workspace `wanted` names: by id, else by name, else by name ignoring case when only one matches, else by folder
 * (a trailing `/` ignored).
 */
export function findWorkspace<W extends Pick<Workspace, "id" | "name" | "path">>(
  workspaces: Iterable<W>,
  wanted: string,
): W | undefined {
  const all = [...workspaces];
  const lower = wanted.toLowerCase();
  const folder = wanted.length > 1 ? wanted.replace(/\/+$/, "") : wanted;
  const ignoringCase = all.filter((workspace) => workspace.name.toLowerCase() === lower);
  return (
    all.find((workspace) => workspace.id === wanted) ??
    all.find((workspace) => workspace.name === wanted) ??
    (ignoringCase.length === 1 ? ignoringCase[0] : undefined) ??
    all.find((workspace) => workspace.path === folder)
  );
}
