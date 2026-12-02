/**
 * The API of a workspace's init files and live evals (#396), imported as `@omfp/daemon/workspace`. A workspace host
 * runs a cordis root context; the user's init file, the workspace's `.omfp/init.ts` and every eval are cordis plugins
 * under it, and receive a `Context` with these services:
 *
 * - `ctx.methods.define(name, handler)`: a method the kernel calls through `workspace.call`. The definition belongs to
 *   the calling plugin and is undone when that plugin is disposed (its init file reloads, its eval is replaced, or the
 *   host restarts); the returned function undoes it earlier. Defining a name that is already defined shadows it: the
 *   latest live definition answers, and disposing it brings the earlier one back.
 * - `ctx.omfp`: the workspace's id and folder.
 *
 * An init file default-exports `apply(ctx)` or a plugin object `{ inject?, apply(ctx) }` (`InitPlugin`); cordis-style
 * modules exporting `apply` (and `inject`) themselves work too. Init files import only types from here (`import type`,
 * erased when Bun loads them): they live outside this package, where neither `@omfp/daemon` nor `cordis` resolves
 * (Bun's runtime resolver plugins do not reach workers), so everything they use at run time comes through `ctx`.
 */

import { type Context, type Inject, Service } from "cordis";
import type { MethodHandler, MethodTable, Origins } from "./registry.ts";

export { Context, Service } from "cordis";
export type { MethodHandler } from "./registry.ts";

declare module "cordis" {
  interface Context {
    /** Methods callable through `workspace.call`. */
    methods: MethodsService;
    /** The workspace this host serves. */
    omfp: OmfpService;
  }
}

/** A plugin object an init file can default-export. */
export interface InitPluginObject {
  inject?: Inject;
  apply(ctx: Context): unknown;
}

/** What an init file default-exports. */
export type InitPlugin = ((ctx: Context) => unknown) | InitPluginObject;

/** `ctx.methods`: defines methods on behalf of the calling plugin. */
export class MethodsService extends Service {
  constructor(
    ctx: Context,
    private readonly table: MethodTable,
    private readonly origins: Origins,
  ) {
    super(ctx, "methods");
  }

  /**
   * Defines `name` until the calling plugin is disposed or the returned function is called. `params` is whatever the
   * caller sent, unchecked; the handler's result (or its promise's) must survive a structured clone.
   */
  define<P = unknown>(name: string, handler: MethodHandler<P>): () => Promise<void> {
    const ctx = this.ctx;
    const origin = this.origins.of(ctx);
    return ctx.effect(() => this.table.add(name, handler, origin), `methods.define(${name})`);
  }
}

/** `ctx.omfp`: the workspace this host serves. */
export class OmfpService extends Service {
  constructor(
    ctx: Context,
    /** The workspace's id in the daemon. */
    readonly workspaceId: string,
    /** The workspace folder (absolute). */
    readonly path: string,
  ) {
    super(ctx, "omfp");
  }
}
