/**
 * What a workspace host defines (#396): the method table behind `ctx.methods` and the origin of every plugin that can
 * define something (an init file, an eval). Definitions of one name stack up: the latest one that is still alive
 * answers, and disposing it brings the previous one back. Every change publishes the `Registry` once the current
 * microtask settles, so the removals and additions of one reload reach the kernel as one notice when they run in one
 * go, and an unchanged registry is never sent twice.
 */

import type { Context, Fiber } from "cordis";
import type { Registry } from "../contracts.ts";

/** Answers `workspace.call` for one method; `params` comes from the wire, unchecked. */
export type MethodHandler<P = unknown> = (params: P) => unknown;

/** The origin of what the host itself defines, outside any init file or eval. */
export const HOST_ORIGIN = "host";

interface Definition {
  handler: MethodHandler<never>;
  origin: string;
}

/** The methods a workspace defines now. */
export class MethodTable {
  private readonly stacks = new Map<string, Definition[]>();
  private scheduled = false;
  private sent: string | undefined;

  constructor(private readonly send: (registry: Registry) => void) {}

  /** Defines `name` on top of its earlier definitions; the returned function removes this definition only. */
  add<P>(name: string, handler: MethodHandler<P>, origin: string): () => void {
    const definition: Definition = { handler, origin };
    const stack = this.stacks.get(name);
    if (stack) stack.push(definition);
    else this.stacks.set(name, [definition]);
    this.changed();
    return () => {
      const current = this.stacks.get(name);
      const index = current?.indexOf(definition) ?? -1;
      if (!current || index < 0) return;
      current.splice(index, 1);
      if (current.length === 0) this.stacks.delete(name);
      this.changed();
    };
  }

  /** Calls the live definition of `name`; `undefined` when there is none. */
  find(name: string): ((params: unknown) => unknown) | undefined {
    const handler = this.stacks.get(name)?.at(-1)?.handler;
    return handler && ((params) => handler(params as never));
  }

  /** The methods now, by name, each with the origin of its live definition. */
  registry(): Registry {
    const methods = [...this.stacks]
      .flatMap(([name, stack]) => {
        const live = stack.at(-1);
        return live ? [{ name, origin: live.origin }] : [];
      })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { methods };
  }

  /** Sends the registry now unless the kernel already has this one (the host calls it once at the end of `init`). */
  publish(): void {
    const registry = this.registry();
    const key = JSON.stringify(registry);
    if (key === this.sent) return;
    this.sent = key;
    this.send(registry);
  }

  private changed(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.publish();
    });
  }
}

/**
 * The origin of each plugin the host loads (its init file path, or `eval:<name>`), keyed by fiber. A registration
 * belongs to the nearest marked fiber above the calling plugin, so the plugins an init file loads count as that file.
 */
export class Origins {
  private readonly byFiber = new Map<number, string>();

  /** Marks the fiber of `ctx` (a plugin's own context) with `origin`; the returned function forgets it. */
  mark(ctx: Context, origin: string): () => void {
    const uid = ctx.fiber.uid;
    if (uid === null) return () => {};
    this.byFiber.set(uid, origin);
    return () => this.byFiber.delete(uid);
  }

  /** The origin of a registration made from `ctx`. */
  of(ctx: Context): string {
    let fiber: Fiber = ctx.fiber;
    for (;;) {
      const origin = fiber.uid === null ? undefined : this.byFiber.get(fiber.uid);
      if (origin !== undefined) return origin;
      const parent = fiber.parent.fiber;
      if (parent.uid === fiber.uid) return HOST_ORIGIN;
      fiber = parent;
    }
  }
}
