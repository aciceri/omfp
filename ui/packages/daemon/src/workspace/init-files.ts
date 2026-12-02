/**
 * The init files of a workspace host (#396): the user's init file, then the workspace's `.omfp/init.ts`, each loaded
 * as a cordis plugin, each one a child of the one before it when that one is active (else of the root). A file that is
 * absent is skipped; one that fails to import or whose `apply` throws is recorded with its error, and the host goes
 * on.
 *
 * Reload: each file's folder is watched (or its nearest existing ancestor, until the folder appears). On a change of a
 * file's content, that file's plugin and those after it are disposed (undoing every registration they made) and loaded
 * again in order; a deleted file just stays unloaded. Bun caches modules by URL, so each new content is imported
 * with a new `?v=<n>` query. Only the init file itself is evaluated again: the modules it imports stay cached as first
 * loaded until the host restarts, and every superseded version of the init file stays in memory until then too.
 */

import { existsSync, type FSWatcher, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { Context, Fiber } from "cordis";
import type { WorkspaceReady } from "../contracts.ts";
import type { InitPluginObject } from "./api.ts";
import { describeError } from "./errors.ts";
import type { Origins } from "./registry.ts";

/** Events of one file within this window are one change (an editor's truncate and write, a rename dance). */
const SETTLE_MS = 25;

/** `FiberState.ACTIVE` and `FiberState.PENDING` (a const enum, which isolated modules cannot read). */
const ACTIVE = 2;
const PENDING = 0;

interface Slot {
  file: string;
  /** The content of the last load; `undefined` while the file is absent or not loaded yet. */
  content: string | undefined;
  /** The cache-busting version of the module imported for `content`. */
  version: number;
  fiber: Fiber | undefined;
  forget: (() => void) | undefined;
  error: string | undefined;
}

/** The chain of init files of one workspace host. */
export class InitFiles {
  private readonly slots: Slot[];
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly root: Context,
    private readonly origins: Origins,
    files: string[],
  ) {
    this.slots = files.map((file) => ({
      file,
      content: undefined,
      version: 0,
      fiber: undefined,
      forget: undefined,
      error: undefined,
    }));
  }

  /** Loads every file in order and reports how it went. */
  async start(): Promise<WorkspaceReady> {
    await this.serialize(() => this.loadFrom(0));
    const ready: WorkspaceReady = { loaded: [], errors: [] };
    for (const slot of this.slots) {
      if (slot.error !== undefined) ready.errors.push({ file: slot.file, message: slot.error });
      else if (slot.fiber) ready.loaded.push(slot.file);
    }
    return ready;
  }

  /** Reloads each file whose content changes from now on. */
  watch(): void {
    this.slots.forEach((slot, index) => {
      new FileWatch(slot.file, () => {
        void this.serialize(() => this.reload(index));
      });
    });
  }

  private serialize(task: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(task);
    return this.queue;
  }

  private async reload(index: number): Promise<void> {
    const slot = this.slots[index];
    if (!slot || (await readText(slot.file)) === slot.content) return;
    for (let i = this.slots.length - 1; i >= index; i--) {
      const loaded = this.slots[i];
      if (loaded) await this.unload(loaded);
    }
    await this.loadFrom(index);
    for (const failed of this.slots.slice(index)) {
      if (failed.error !== undefined) console.error(`workspace init ${failed.file}: ${failed.error}`);
    }
  }

  private async loadFrom(index: number): Promise<void> {
    for (let i = index; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (slot) await this.load(slot, this.parentOf(i));
    }
  }

  /** The nearest active init plugin before `index`, else the root. */
  private parentOf(index: number): Context {
    for (let i = index - 1; i >= 0; i--) {
      const fiber = this.slots[i]?.fiber;
      if (fiber?.state === ACTIVE) return fiber.ctx;
    }
    return this.root;
  }

  private async load(slot: Slot, parent: Context): Promise<void> {
    slot.error = undefined;
    const content = await readText(slot.file);
    if (content !== slot.content) slot.version++;
    slot.content = content;
    if (content === undefined) return;
    let plugin: InitPluginObject;
    try {
      // The init file is chosen at run time, and the query busts Bun's module cache (see the header).
      plugin = toPlugin(await import(`${slot.file}?v=${slot.version}`));
    } catch (error) {
      slot.error = describeError(error);
      return;
    }
    const fiber = parent.use({
      name: slot.file,
      ...(plugin.inject === undefined ? {} : { inject: plugin.inject }),
      apply: (ctx: Context) => {
        slot.forget = this.origins.mark(ctx, slot.file);
        return plugin.apply(ctx);
      },
    });
    slot.fiber = fiber;
    try {
      await fiber;
    } catch (error) {
      slot.error = describeError(error);
      await this.unload(slot);
      return;
    }
    if (fiber.state === PENDING) slot.error = `waits for services: ${Object.keys(fiber.inject).join(", ")}`;
  }

  private async unload(slot: Slot): Promise<void> {
    const fiber = slot.fiber;
    slot.fiber = undefined;
    await fiber?.dispose();
    slot.forget?.();
    slot.forget = undefined;
  }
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

async function readText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Calls `changed` (settled over `SETTLE_MS`) when `file` may have changed: watches the file's folder, or its nearest
 * existing ancestor until the folder appears, and follows the folder when it is deleted or created again.
 */
class FileWatch {
  private watcher: FSWatcher | undefined;
  private dir: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly file: string,
    private readonly changed: () => void,
  ) {
    this.arm();
  }

  /** Watches the nearest existing folder of the file; `true` when that folder changed. */
  private arm(): boolean {
    let dir = dirname(this.file);
    while (!existsSync(dir)) {
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    if (dir === this.dir && this.watcher) return false;
    this.watcher?.close();
    this.dir = dir;
    try {
      this.watcher = watch(dir, { persistent: false }, (_event, name) => this.event(name));
      this.watcher.on("error", () => {
        this.watcher?.close();
        this.watcher = undefined;
        this.event(null);
      });
    } catch {
      this.watcher = undefined;
    }
    return true;
  }

  private event(name: string | null): void {
    const moved = this.arm();
    if (!moved && name !== null && name !== basename(this.file) && this.dir === dirname(this.file)) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(this.changed, SETTLE_MS);
  }
}
