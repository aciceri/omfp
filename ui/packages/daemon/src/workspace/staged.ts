/**
 * Stage only reversible registrations. Code is trusted local TypeScript, just like live eval. This prevents
 * partial publication through ctx, not arbitrary filesystem or network effects by its author (DMN-1739).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { decode } from "@omfp/core";
import type { Context, Fiber } from "cordis";
import { preview } from "../features/widgets/preview.ts";
import { RpcFailure } from "../rpc.ts";
import type { Declarations, Origins } from "./registry.ts";

type Remove = () => void;
type Install = () => Remove;
const capture = new AsyncLocalStorage<Batch>();

/** Cordis retains the disposer even if the registration has not yet been published. */
export function registration(install: Install, module?: string): Remove {
  const current = capture.getStore();
  return current ? current.add(install, module) : install();
}

class Batch {
  #phase: "building" | "ready" | "live" | "retired" = "building";
  readonly #entries = new Map<Install, { readonly module: string | undefined; remove?: Remove }>();
  add(install: Install, module: string | undefined) {
    if (this.#phase !== "building" || this.#entries.size >= 256)
      throw new Error("A proposal must declare at most 256 entries before it is ready.");
    this.#entries.set(install, { module });
    return () => {
      this.#entries.get(install)?.remove?.();
      this.#entries.delete(install);
    };
  }
  context(ctx: Context) {
    const keep =
      <Args extends unknown[], Result>(define: (...args: Args) => Result) =>
      (...args: Args) => {
        if (this.#phase !== "building") throw new Error("Declarations must finish before publication.");
        return capture.run(this, () => define(...args));
      };
    return Object.freeze({
      methods: Object.freeze({ define: keep(ctx.methods.define.bind(ctx.methods)) }),
      agents: Object.freeze({ tool: keep(ctx.agents.tool.bind(ctx.agents)) }),
      views: Object.freeze({ define: keep(ctx.views.define.bind(ctx.views)) }),
      widgets: Object.freeze({ define: keep(ctx.widgets.define.bind(ctx.widgets)) }),
      call: ((method, params) => {
        if (this.#phase !== "live")
          throw new Error(
            "Use ctx.call inside a published callback. It cannot run during preparation or after replacement.",
          );
        return ctx.call(method, params);
      }) satisfies Context["call"],
    });
  }
  ready(webDir?: string) {
    if (this.#phase !== "building") throw stale();
    this.#phase = "ready";
    return preview(
      Array.from(this.#entries.values()).flatMap((item) => item.module ?? []),
      webDir,
    );
  }
  activate() {
    if (this.#phase !== "ready") throw stale();
    // Only Stacks.add and its inverse run here. No plugin code and no await until every key has switched.
    for (const [install, entry] of this.#entries) entry.remove = install();
    this.#phase = "live";
  }
  retire() {
    this.#phase = "retired";
    for (const entry of this.#entries.values()) entry.remove?.();
    this.#entries.clear();
  }
}

function stale() {
  return new RpcFailure(
    "conflict",
    "The proposal expired or its workspace changed. No changes were activated. Read the current catalog and prepare a fresh version.",
  );
}

const Proposal = decode.struct({
  name: decode.where(decode.str, (s) => /^[A-Za-z0-9_-]{1,64}$/.test(s)),
  code: decode.where(decode.str, (s) => s.length > 0 && s.length <= 65536),
  activation: decode.str,
});
interface Live {
  readonly batch: Batch;
  readonly fiber: Fiber;
  readonly forget: () => void;
}
interface Candidate extends Live {
  readonly current: (() => boolean) | undefined;
  readonly name: string;
  readonly output: string;
  readonly activation: string;
}
async function retire(item: Live) {
  item.batch.retire();
  try {
    await item.fiber.dispose();
  } finally {
    item.forget();
  }
}

/** Each uncommitted candidate lives only on its workspace host and expires even if the requester disappears. */
export class StagedPlugins {
  readonly #pending = new Map<string, Candidate & { timer: Timer }>();
  readonly #live = new Map<string, Live>();
  #building = 0;
  constructor(
    private readonly root: Context,
    private readonly origins: Origins,
    private readonly dir: string,
    private readonly registry: Declarations,
    private readonly run: (code: string, origin: string, ctx: unknown) => Promise<unknown>,
    private readonly webDir?: string,
  ) {}
  async prepare(raw: unknown) {
    const proposal = decode.decodeOrUndefined(Proposal, raw);
    if (!proposal)
      throw new RpcFailure(
        "bad_request",
        "A named plugin needs bounded source and the expected activation. Nothing was staged. Check the declaration.",
      );
    const { name, code, activation } = proposal;
    if (activation !== this.registry.activation) throw stale();
    if (this.#building + this.#pending.size >= 16 || (!this.#live.has(name) && this.#live.size >= 128))
      throw new RpcFailure(
        "limit_reached",
        "The workspace cannot stage another plugin. Allow pending edits to finish or replace an existing name.",
      );
    const origin = `eval:staged/${name}`;
    const batch = new Batch();
    let forget = () => {};
    let output = "";
    const fiber = this.root.use({
      name: origin,
      apply: async (ctx: Context) => {
        forget = this.origins.mark(ctx, { label: origin, dir: this.dir });
        output = Bun.inspect(await this.run(code, origin, batch.context(ctx)));
        if (Buffer.byteLength(output) > 1024 * 1024) throw new Error("The plugin returned more than 1 MiB.");
      },
    });
    this.#building++;
    let timer: Timer | undefined;
    try {
      const current = await Promise.race([
        Promise.resolve(fiber).then(() => batch.ready(this.webDir)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Plugin preparation timed out.")), 6000);
        }),
      ]);
      if (activation !== this.registry.activation) throw stale();
      const id = crypto.randomUUID();
      const expiry = setTimeout(() => {
        this.discard(id);
      }, 10000);
      this.#pending.set(id, { current, batch, name, fiber, output, activation, forget, timer: expiry });
      return { id };
    } catch (error) {
      batch.retire();
      void fiber
        .dispose()
        .catch(() => console.warn("A failed staged plugin could not be disposed. Reload the workspace."))
        .finally(forget);
      if (error instanceof RpcFailure) throw error;
      throw new RpcFailure(
        "eval_failed",
        "The plugin could not finish preparation. The previous registrations remain active. Check syntax and use only supported declarations.",
      );
    } finally {
      this.#building--;
      clearTimeout(timer);
    }
  }
  #take(id: string) {
    const item = this.#pending.get(id);
    if (!item) throw stale();
    clearTimeout(item.timer);
    this.#pending.delete(id);
    return item;
  }
  discard(id: string) {
    if (this.#pending.has(id))
      void retire(this.#take(id)).catch(() =>
        console.warn("A staged plugin could not be disposed. Reload the workspace."),
      );
    return null;
  }
  async activate(id: string) {
    const candidate = this.#take(id);
    if (candidate.activation !== this.registry.activation || candidate.current?.() === false) {
      await retire(candidate);
      throw stale();
    }
    const prior = this.#live.get(candidate.name);
    try {
      candidate.batch.activate();
    } catch (error) {
      await retire(candidate);
      throw error;
    }
    const { batch, fiber, forget } = candidate;
    this.#live.set(candidate.name, { batch, fiber, forget });
    // Retire removes old entries synchronously before Cordis drains their running callbacks.
    const drained = prior && retire(prior);
    this.registry.activated();
    const activation = this.registry.activation;
    await drained;
    return { output: candidate.output, activation };
  }
}
