/**
 * The views manifest (AGT-010, AGT-060, `{ default?, views: { <id>: { title, layout } }, panels? }`) as pure functions
 * over its JSON, after the Rust daemon's `widgets/manifest.rs`, `layout.rs` and `mounts.rs`: the check `views.set`
 * runs (the rules and messages the app shares), and the mount edits of `views.mount`, `views.mount_update` and
 * `views.unmount` (DMN-1275, AGT-062): widget nodes whose `instance` prop is the mount id, in a view or as the floating
 * panel `panels.<id>`. Views keep the manifest's key order, which is the windows' order (AGT-395); a view a mount
 * creates goes last.
 */

/** Layout containers (AGT-010). */
const CONTAINERS: readonly string[] = ["row", "col", "tabs", "stack"];

type Json = unknown;
type JsonObject = Record<string, Json>;

/**
 * The default manifest (AGT-010): what a workspace without views shows, the core's view (the header over the chat);
 * a flavor declares its own (`@omfp/flavor`'s adds the side canvas).
 */
export function defaultManifest(): JsonObject {
  return {
    $schema: "omfp://schemas/views.json",
    default: "default",
    views: {
      default: {
        title: "Default",
        layout: ["col", {}, "omfp:header", ["tabs", { id: "main" }, "omfp:chat"]],
      },
    },
  };
}

function isObject(value: Json): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sortedKeys(object: JsonObject): string[] {
  return Object.keys(object).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The view ids of `views` in the manifest's order (AGT-395): its key order, which JSON text, `JSON.parse`,
 * `structuredClone` and the store keep (except that ids which are array indices, like `"2"`, come first, ascending).
 */
export function viewIds(views: JsonObject): string[] {
  return Object.keys(views);
}

/** The first rule of AGT-010 / AGT-060 `manifest` breaks, as `<JSON path>: <reason>`; `undefined` when valid. */
export function checkManifest(manifest: Json): string | undefined {
  if (!isObject(manifest) || !isObject(manifest.views)) return "views: expected an object of views";
  const views = manifest.views;
  if (Object.keys(views).length === 0) return "views: no view";
  for (const id of viewIds(views)) {
    const view = views[id];
    if (!isObject(view)) return `views.${id}: expected { title, layout }`;
    const error = checkNode(view.layout, `views.${id}.layout`);
    if (error !== undefined) return error;
  }
  if (manifest.panels !== undefined) {
    if (!isObject(manifest.panels)) return "panels: expected an object of panels";
    for (const id of sortedKeys(manifest.panels)) {
      const error = checkNode(manifest.panels[id], `panels.${id}`);
      if (error !== undefined) return error;
    }
  }
  const wanted = manifest.default;
  if (wanted !== undefined && !(typeof wanted === "string" && wanted in views)) {
    return `default: no view ${typeof wanted === "string" ? wanted : JSON.stringify(wanted)}`;
  }
  return undefined;
}

function checkNode(node: Json, path: string): string | undefined {
  const shape = `${path}: expected a widget name, [widget, props] or [container, props, ...children]`;
  if (typeof node === "string") return node.trim() === "" ? `${path}: a widget name is empty` : undefined;
  if (!Array.isArray(node) || typeof node[0] !== "string") return shape;
  const [head, props, ...children] = node as [string, Json, ...Json[]];
  if (head.trim() === "") return `${path}: a widget name is empty`;
  if (!isObject(props)) return `${path}: ${head} needs a props object`;
  if (!CONTAINERS.includes(head))
    return children.length === 0 ? undefined : `${path}: a widget reference is [name, props]`;
  if (children.length === 0) return `${path}: ${head} has no children`;
  const sizes = props.sizes;
  if (
    sizes !== undefined &&
    !(
      Array.isArray(sizes) &&
      sizes.length === children.length &&
      sizes.every((size) => typeof size === "number" && size > 0)
    )
  ) {
    return `${path}: sizes must be ${children.length} positive numbers`;
  }
  for (const [index, child] of children.entries()) {
    const error = checkNode(child, `${path}[${index + 2}]`);
    if (error !== undefined) return error;
  }
  return undefined;
}

/** Whether two manifests are the same JSON with their views in the same order (AGT-395), whatever other key order. */
export function sameManifest(a: Json, b: Json): boolean {
  return Bun.deepEquals(a, b, true) && sameViewOrder(a, b);
}

/** Whether two manifests list their views in the same order (AGT-395). */
export function sameViewOrder(a: Json, b: Json): boolean {
  const order = (manifest: Json): string =>
    isObject(manifest) && isObject(manifest.views) ? JSON.stringify(viewIds(manifest.views)) : "";
  return order(a) === order(b);
}

/**
 * Where `views.mount` puts a widget in a view (DMN-1275); `default` (no `place` given): the `side` tabs when the view
 * has them, else the end (the core's view has none, a flavor's may).
 */
export type Place = "side_tab" | "main_tab" | "end" | "default";

/** Why a mount edit failed: `invalid` is a `bad_request`, `not_found` a `not_found` (DMN-1275). */
export class MountError extends Error {
  constructor(
    readonly code: "invalid" | "not_found",
    message: string,
  ) {
    super(message);
  }
}

function isContainer(node: Json): node is [string, JsonObject, ...Json[]] {
  return Array.isArray(node) && typeof node[0] === "string" && CONTAINERS.includes(node[0]);
}

function childrenOf(node: Json): Json[] {
  return isContainer(node) ? node.slice(2) : [];
}

/** The reference of a widget node: the node itself or its first item. */
function referenceOf(node: Json): string | undefined {
  if (typeof node === "string") return node;
  return Array.isArray(node) && typeof node[0] === "string" ? node[0] : undefined;
}

/** The instance of a widget node (AGT-010): its `instance` prop when it is a string, else its reference. */
function instanceOf(node: Json): string | undefined {
  const reference = referenceOf(node);
  if (reference === undefined) return undefined;
  const props = Array.isArray(node) ? node[1] : undefined;
  return isObject(props) && typeof props.instance === "string" ? props.instance : reference;
}

function anyWidget(node: Json, test: (widget: Json) => boolean): boolean {
  return isContainer(node) ? childrenOf(node).some((child) => anyWidget(child, test)) : test(node);
}

function shows(node: Json, instance: string): boolean {
  return anyWidget(node, (widget) => instanceOf(widget) === instance);
}

function isMount(node: Json, id: string): boolean {
  return !isContainer(node) && instanceOf(node) === id;
}

/** Calls `visit` with every widget node of mount `id` in `node`, and a setter replacing it. */
function eachMount(node: Json, id: string, visit: (found: Json, set: (value: Json) => void) => void): void {
  if (!isContainer(node)) return;
  for (let index = 2; index < node.length; index++) {
    const child = node[index];
    if (isContainer(child)) eachMount(child, id, visit);
    else if (isMount(child, id))
      visit(child, (value) => {
        node[index] = value;
      });
  }
}

/** `node` without the nodes of mount `id`: `undefined` when nothing is left of it; containers keep their kept weights. */
function prune(node: Json, id: string, removed: { value: boolean }): Json | undefined {
  if (isMount(node, id)) {
    removed.value = true;
    return undefined;
  }
  if (!isContainer(node)) return node;
  const [kind, props, ...children] = node;
  const sizes = Array.isArray(props.sizes) ? props.sizes : undefined;
  const kept: Json[] = [];
  const weights: Json[] = [];
  for (const [index, child] of children.entries()) {
    const pruned = prune(child, id, removed);
    if (pruned === undefined) continue;
    kept.push(pruned);
    if (sizes !== undefined && index < sizes.length) weights.push(sizes[index]);
  }
  if (kept.length === 0) return undefined;
  return [kind, sizes === undefined ? { ...props } : { ...props, sizes: weights }, ...kept];
}

function viewsOf(manifest: JsonObject): JsonObject {
  if (!isObject(manifest.views)) throw new MountError("invalid", "the views have no views");
  return manifest.views;
}

/** The view a widget goes to without a `view`: the manifest's `default` when it names a view, else the first one. */
function defaultView(manifest: JsonObject): string | undefined {
  const views = isObject(manifest.views) ? manifest.views : {};
  const wanted = manifest.default;
  if (typeof wanted === "string" && wanted in views) return wanted;
  return viewIds(views)[0];
}

/** A manifest without panel `id` and the nodes of mount `id` in every view but `except`. */
interface Removal {
  views: string[];
  removedViews: string[];
  panel: boolean;
}

function remove(manifest: JsonObject, id: string, except: string | undefined): Removal {
  const removal: Removal = { views: [], removedViews: [], panel: false };
  if (isObject(manifest.panels) && id in manifest.panels) {
    delete manifest.panels[id];
    removal.panel = true;
    if (Object.keys(manifest.panels).length === 0) delete manifest.panels;
  }
  const views = viewsOf(manifest);
  for (const viewId of viewIds(views)) {
    const view = views[viewId];
    if (viewId === except || !isObject(view) || view.layout === undefined) continue;
    const removed = { value: false };
    const pruned = prune(view.layout, id, removed);
    if (!removed.value) continue;
    if (pruned === undefined) {
      delete views[viewId];
      removal.removedViews.push(viewId);
    } else {
      view.layout = pruned;
      removal.views.push(viewId);
    }
  }
  if (Object.keys(views).length === 0) {
    throw new MountError(
      "invalid",
      `removing ${id} would leave no view: it is all the workspace's only view shows; mount something else there first`,
    );
  }
  if (typeof manifest.default === "string" && removal.removedViews.includes(manifest.default)) delete manifest.default;
  return removal;
}

function isMounted(manifest: JsonObject, id: string): boolean {
  if (isObject(manifest.panels) && id in manifest.panels) return true;
  return Object.values(isObject(manifest.views) ? manifest.views : {}).some(
    (view) => isObject(view) && view.layout !== undefined && shows(view.layout, id),
  );
}

function checked(manifest: JsonObject): void {
  const error = checkManifest(manifest);
  if (error !== undefined) throw new MountError("invalid", `the result would be invalid: ${error}`);
}

/** Appends `child` to the container `node`; with `sizes`, it weighs the mean of its siblings (UI-300). */
function append(node: [string, JsonObject, ...Json[]], child: Json): void {
  const sizes = node[1].sizes;
  if (Array.isArray(sizes)) {
    const weights = sizes.filter((size): size is number => typeof size === "number");
    const mean = weights.length === 0 ? 1 : weights.reduce((sum, size) => sum + size, 0) / weights.length;
    sizes.push(Math.round(mean * 10_000) / 10_000);
  }
  node.push(child);
}

function findSlot(node: Json, id: string): [string, JsonObject, ...Json[]] | undefined {
  if (!isContainer(node)) return undefined;
  if (node[0] === "tabs" && node[1].id === id) return node;
  for (const child of childrenOf(node)) {
    const found = findSlot(child, id);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * `manifest` with the widget node added to view `viewId` at `place`; a new id creates a view showing only it, after
 * the others (AGT-395).
 */
function add(manifest: JsonObject, node: Json, viewId: string, place: Place): void {
  const views = viewsOf(manifest);
  const view = views[viewId];
  if (!isObject(view)) {
    views[viewId] = { title: viewId, layout: node };
    return;
  }
  if (view.layout === undefined) throw new MountError("invalid", `view "${viewId}" has no layout`);
  const instance = instanceOf(node) ?? "";
  if (shows(view.layout, instance)) {
    throw new MountError(
      "invalid",
      `view "${viewId}" already shows ${instance}; give the new one another \`instance\` prop to add a second one`,
    );
  }
  const slot = place === "side_tab" || place === "default" ? "side" : place === "main_tab" ? "main" : undefined;
  const container = slot === undefined ? undefined : findSlot(view.layout, slot);
  if (container !== undefined) {
    append(container, node);
  } else if (slot !== undefined && place !== "default") {
    throw new MountError(
      "invalid",
      `view "${viewId}" has no \`tabs\` container with "id": "${slot}"; use place: "end", or another view`,
    );
  } else if (isContainer(view.layout)) {
    append(view.layout, node);
  } else {
    view.layout = ["row", {}, view.layout, node];
  }
}

/** A widget to mount (DMN-1275). */
export interface Mount {
  id: string;
  reference: string;
  props: JsonObject;
  /** `panel`: the floating panel `panels.<id>`; else a view (`undefined`: the default one) at `place`. */
  target: { panel: true } | { panel: false; view: string | undefined; place: Place };
}

/** A manifest with a mount placed or updated (DMN-1275, AGT-062). */
export interface Placed {
  manifest: JsonObject;
  reference: string;
  /** `undefined` for a panel. */
  view: string | undefined;
  replaced: boolean;
}

/**
 * `manifest` (`null`: the default one) with `mount` placed (DMN-1275): a node of the mount already in the target view
 * is replaced in place, any other (another view, the panel) removed.
 */
export function mount(current: Json, mount: Mount): Placed {
  const manifest = (isObject(current) ? structuredClone(current) : defaultManifest()) as JsonObject;
  const props = { ...mount.props, instance: mount.id };
  const node: Json = [mount.reference, props];
  const replaced = isMounted(manifest, mount.id);
  let view: string | undefined;
  if (mount.target.panel) {
    remove(manifest, mount.id, undefined);
    if (!isObject(manifest.panels)) manifest.panels = {};
    (manifest.panels as JsonObject)[mount.id] = node;
  } else {
    view = mount.target.view ?? defaultView(manifest);
    if (view === undefined) throw new MountError("invalid", "the views have no views");
    const target = viewsOf(manifest)[view];
    let inPlace = false;
    if (isObject(target) && target.layout !== undefined) {
      if (isMount(target.layout, mount.id)) {
        target.layout = node;
        inPlace = true;
      } else {
        eachMount(target.layout, mount.id, (_found, set) => {
          if (!inPlace) set(node);
          inPlace = true;
        });
      }
    }
    remove(manifest, mount.id, inPlace ? view : undefined);
    if (!inPlace) add(manifest, node, view, mount.target.place);
  }
  checked(manifest);
  return { manifest, reference: mount.reference, view, replaced };
}

/** Merges `props` into a widget node (a `null` value deletes the prop); `instance` never changes. */
function merge(node: Json, props: JsonObject): Json {
  const own: JsonObject = Array.isArray(node) && isObject(node[1]) ? { ...node[1] } : {};
  for (const [key, value] of Object.entries(props)) {
    if (key === "instance") continue;
    if (value === null) delete own[key];
    else own[key] = value;
  }
  return [referenceOf(node), own];
}

function notMounted(id: string): MountError {
  return new MountError("not_found", `nothing is mounted with the id ${id}`);
}

/** `manifest` with `props` merged into the panel `id` and every node of mount `id` (AGT-062). */
export function update(current: Json, id: string, props: JsonObject): Placed {
  if (!isObject(current)) throw notMounted(id);
  const manifest = structuredClone(current) as JsonObject;
  let found: { reference: string; view: string | undefined } | undefined;
  if (isObject(manifest.panels) && id in manifest.panels) {
    const panel = manifest.panels[id];
    if (isContainer(panel)) {
      throw new MountError("invalid", `panel ${id} is a layout of several widgets: declare it in init.ts instead`);
    }
    manifest.panels[id] = merge(panel, props);
    found = { reference: referenceOf(panel) ?? "", view: undefined };
  }
  const views = isObject(manifest.views) ? manifest.views : {};
  for (const viewId of viewIds(views)) {
    const view = views[viewId];
    if (!isObject(view) || view.layout === undefined) continue;
    if (isMount(view.layout, id)) {
      found ??= { reference: referenceOf(view.layout) ?? "", view: viewId };
      view.layout = merge(view.layout, props);
      continue;
    }
    eachMount(view.layout, id, (node, set) => {
      found ??= { reference: referenceOf(node) ?? "", view: viewId };
      set(merge(node, props));
    });
  }
  if (found === undefined) throw notMounted(id);
  checked(manifest);
  return { manifest, reference: found.reference, view: found.view, replaced: true };
}

/** `manifest` without the panel `id` and the nodes of mount `id` (DMN-1275). */
export function unmount(current: Json, id: string): Removal & { manifest: JsonObject } {
  if (!isObject(current)) throw notMounted(id);
  const manifest = structuredClone(current) as JsonObject;
  const removal = remove(manifest, id, undefined);
  if (!removal.panel && removal.views.length === 0 && removal.removedViews.length === 0) throw notMounted(id);
  checked(manifest);
  return { ...removal, manifest };
}
