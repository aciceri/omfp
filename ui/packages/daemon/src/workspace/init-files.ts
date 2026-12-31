/**
 * The init files of a workspace host (#396): the user's init file, then the workspace's `.omfp/init.ts`, each loaded
 * through the loader (`loader.ts`) as a cordis plugin, each one a child of the one before it when that one is active
 * (else of the root). A file that is absent is skipped; one that fails to load or whose `apply` throws is recorded with
 * its error, and the host goes on.
 *
 * Like Emacs' `load-file`, editing a file does nothing by itself: `load` (at start, then on `workspace.reload`)
 * disposes every init plugin (undoing all they declared), starts a new loader generation, so the files and the user's
 * modules they import are imported fresh, and applies them again in order. Jobs and window declarations are
 * published together after the load (DMN-1452, DMN-1918). Evals live beside the init plugins and stay.
 */

import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type { Context, Fiber } from "cordis";
import type { InitError, WorkspaceReady } from "../contracts.ts";
import type { InitPluginObject } from "./api.ts";
import type { Loader } from "./loader.ts";
import type { Declarations, Origins } from "./registry.ts";

/** `FiberState.ACTIVE` and `FiberState.PENDING` (a const enum, which isolated modules cannot read). */
const ACTIVE = 2;
const PENDING = 0;

interface Slot {
  file: string;
  fiber: Fiber | undefined;
  forget: (() => void) | undefined;
  error: string | undefined;
}

/** The chain of init files of one workspace host (or of the user host: the user's init file alone). */
export class InitFiles {
  private readonly slots: Slot[];
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly root: Context,
    private readonly origins: Origins,
    private readonly loader: Loader,
    private readonly declarations: Declarations,
    files: string[],
    /**
     * Whether a plugin waiting for services is an error (it is in a workspace host; in the user host it waits for
     * `omfp` or `call`, which only workspaces have, DMN-1272).
     */
    private readonly waitingFails = true,
  ) {
    this.slots = files.map((file) => ({ file, fiber: undefined, forget: undefined, error: undefined }));
  }

  /** Disposes the init plugins, then loads every file afresh, in order; loads run one at a time. */
  load(): Promise<WorkspaceReady> {
    const loading = this.queue.then(() =>
      this.declarations.batchReload(async () => {
        const ready = await this.reload();
        this.declarations.setErrors(ready.errors);
        return ready;
      }),
    );
    // The queue only keeps the order: the caller gets `loading` and its failure.
    this.queue = loading.catch(() => {});
    return loading;
  }

  private async reload(): Promise<WorkspaceReady> {
    for (const slot of this.slots.toReversed()) await this.unload(slot);
    this.loader.next();
    for (const [index, slot] of this.slots.entries()) await this.apply(slot, this.parentOf(index));
    const loaded: string[] = [];
    const errors: InitError[] = [];
    for (const { file, fiber, error } of this.slots) {
      if (error !== undefined) errors.push({ file, message: error });
      else if (fiber) loaded.push(file);
    }
    return { loaded, errors };
  }

  /** The nearest active init plugin before `index`, else the root. */
  private parentOf(index: number): Context {
    for (let i = index - 1; i >= 0; i--) {
      const fiber = this.slots[i]?.fiber;
      if (fiber?.state === ACTIVE) return fiber.ctx;
    }
    return this.root;
  }

  private async apply(slot: Slot, parent: Context): Promise<void> {
    slot.error = undefined;
    if (!existsSync(slot.file)) return;
    let plugin: InitPluginObject;
    try {
      plugin = toPlugin(await this.loader.import(slot.file));
    } catch (error) {
      slot.error = this.loader.describe(error);
      return;
    }
    const origin = { label: slot.file, dir: dirname(slot.file) };
    const fiber = parent.use({
      name: slot.file,
      ...(plugin.inject === undefined ? {} : { inject: plugin.inject }),
      apply: (ctx: Context) => {
        slot.forget = this.origins.mark(ctx, origin);
        return effectOf(plugin.apply(ctx));
      },
    });
    slot.fiber = fiber;
    try {
      await fiber;
    } catch (error) {
      slot.error = this.loader.describe(error);
      await this.unload(slot);
      return;
    }
    if (fiber.state === PENDING && this.waitingFails) {
      slot.error = `waits for services: ${Object.keys(fiber.inject).join(", ")}`;
    }
  }

  private async unload(slot: Slot): Promise<void> {
    const fiber = slot.fiber;
    slot.fiber = undefined;
    await fiber?.dispose();
    slot.forget?.();
    slot.forget = undefined;
  }
}

/** A disposer of an init plugin; cordis runs it when the plugin is disposed. */
type Disposer = () => unknown;

/**
 * What cordis may take of an init plugin's return value: a function (a disposer), or the promise of one, which cordis
 * awaits, so async inits load before the file counts as loaded and their errors surface. Anything else is dropped:
 * cordis refuses it as an effect, and `(ctx) => ctx.plugin(other)` returns a fiber.
 */
function effectOf(value: unknown): Disposer | Promise<Disposer | undefined> | undefined {
  return value instanceof Promise ? value.then(disposerOf) : disposerOf(value);
}

function disposerOf(value: unknown): Disposer | undefined {
  return typeof value === "function" ? (value as Disposer) : undefined;
}

/** The plugin of an init module: its default export, or the module itself when it exports `apply`. */
function toPlugin(module: Record<string, unknown>): InitPluginObject {
  const value = module.default ?? module;
  if (typeof value === "function") return { apply: (ctx) => (value as (ctx: Context) => unknown)(ctx) };
  if (typeof value === "object" && value !== null && "apply" in value && typeof value.apply === "function") {
    return value as InitPluginObject;
  }
  throw new Error("an init file must default-export apply(ctx) or a plugin object { inject?, apply(ctx) }");
}
