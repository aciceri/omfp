/**
 * Widgets (#396): the widget base `<widgetBase>/…` (DMN-972), serving the modules the workspaces declare
 * (`ctx.widgets.define`, `ctx.window.load`) and the files they import, compiled (`features/views/hub.ts`); the built-in
 * `omfp:<name>` widgets come with the app bundle. Methods: `widgets.compile` (a card's one-file widget, PRT-225),
 * `widgets.copy` (a built-in, or the folder of the widget the workspace declares under that name, e.g. a flavor's,
 * into `.omfp/widgets/<name>/`, a live widget until the next reload, DMN-981),
 * `widgets.state_set` (`useStored`, DMN-086), and the windows' reports with what agents read and ask of them:
 * `widgets.report` (PRT-043), `views.errors` (PRT-116), `windows.list`, `windows.state`, `windows.run` and
 * `windows.check_widget` (PRT-123, PRT-124).
 */

import { cpSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { CompiledWidget, WidgetCopied } from "@omfp/protocol";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { secret } from "../kernel/ids.ts";
import { RpcFailure } from "../rpc.ts";
import { hubOf } from "./views/hub.ts";
import { WindowReports } from "./views/windows.ts";
import { WIDGET_NAME } from "./views.ts";
import { CompileFailure, compileCard } from "./widgets/compile.ts";

/** Largest JSON value a widget may store (DMN-086). */
const MAX_STORED_BYTES = 256 * 1024;

/** A widget folder's entry files, in the order one is taken. */
const ENTRIES = ["index.tsx", "index.ts", "index.jsx", "index.js"] as const;

export function install(k: KernelContext): void {
  const hub = hubOf(k);
  const reports = new WindowReports(k, hub);

  k.http.route(k.http.widgetBase, (request, rest) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("method not allowed", { status: 405 });
    }
    return hub.serve(rest);
  });

  k.methods.define("widgets.compile", async (raw): Promise<CompiledWidget> => {
    const code = new Params("widgets.compile", raw).string("code");
    try {
      return { module: await compileCard(code, hub.exports()) };
    } catch (error) {
      if (error instanceof CompileFailure) throw new RpcFailure("bad_request", error.message);
      throw error;
    }
  });

  k.methods.define("widgets.state_set", (raw) => {
    const params = new Params("widgets.state_set", raw);
    const workspaceId = params.string("workspaceId");
    const instance = params.string("instance");
    const key = params.string("key");
    if (!params.has("value")) throw params.invalid("`value` is required (`null` deletes the key)");
    const value = params.raw("value");
    const size = Buffer.byteLength(JSON.stringify(value) ?? "null");
    if (size > MAX_STORED_BYTES) {
      throw new RpcFailure(
        "bad_request",
        `a stored value is at most ${MAX_STORED_BYTES} bytes of JSON; this one has ${size}`,
      );
    }
    k.workspaces.require(workspaceId);
    hub.setStored(workspaceId, instance, key, value ?? null);
    return {};
  });

  k.methods.define("widgets.copy", (raw): WidgetCopied => {
    const params = new Params("widgets.copy", raw);
    const workspace = k.workspaces.require(params.string("workspaceId"));
    const widget = params.string("widget");
    if (!widget.startsWith("omfp:")) {
      throw new RpcFailure("bad_request", `cannot copy ${JSON.stringify(widget)}: expected omfp:<name>`);
    }
    const source = widget.slice("omfp:".length);
    const target = params.optionalString("name") ?? source;
    for (const name of [source, target]) {
      if (!WIDGET_NAME.test(name) || name.startsWith(".")) {
        throw new RpcFailure(
          "bad_request",
          `invalid widget name ${JSON.stringify(name)}: ASCII letters, digits, \`_\`, \`-\` and \`.\` (not first)`,
        );
      }
    }
    // A widget the workspace declares under the name (a flavor's `omfp:<name>`, AGT-022) is copied from its folder.
    const declared = workspace.registry.widgets.find((candidate) => candidate.name === source);
    let from: string;
    if (declared !== undefined) {
      from = dirname(declared.path);
    } else {
      const webDir = k.options.webDir;
      if (webDir === undefined) {
        throw new RpcFailure("not_found", "no built-in widgets: the daemon serves no web bundle");
      }
      from = join(webDir, "builtin-widgets", source);
    }
    if (!statSync(from, { throwIfNoEntry: false })?.isDirectory()) {
      throw new RpcFailure("not_found", `no widget ${widget}`);
    }
    const widgets = join(workspace.path, ".omfp", "widgets");
    const to = join(widgets, target);
    // A copy of a declared widget under its own name replaces it until the next reload.
    const taken = workspace.registry.widgets.some((other) => other.name === target && other !== declared);
    if (existsSync(to) || taken) {
      throw new RpcFailure("conflict", `the workspace already has a widget ${target}`);
    }
    // Copied under a hidden name, then renamed: nobody sees half a widget.
    const staging = join(widgets, `.${target}.${secret(6)}.tmp`);
    try {
      mkdirSync(widgets, { recursive: true });
      cpSync(from, staging, { recursive: true, dereference: true });
      renameSync(staging, to);
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      if (existsSync(to)) throw new RpcFailure("conflict", `the workspace already has a widget ${target}`);
      throw new RpcFailure(
        "internal",
        `cannot copy ${widget}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    // A declared widget keeps its entry's file name; a built-in one is found by the folder conventions.
    const entry =
      declared !== undefined
        ? join(to, basename(declared.path))
        : ENTRIES.map((name) => join(to, name)).find((file) => existsSync(file));
    if (entry !== undefined) hub.setLiveWidget(workspace.id, target, entry);
    return { name: target };
  });

  k.methods.define("widgets.report", (raw, call) => reports.report(raw, call));
  k.methods.define("views.errors", (raw) => reports.errors(raw));
  k.methods.define("windows.list", (raw) => reports.list(raw));
  k.methods.define("windows.state", (raw) => reports.state(raw));
  k.methods.define("windows.run", (raw) => reports.run(raw));
  k.methods.define("windows.check_widget", (raw) => reports.check(raw));
}
