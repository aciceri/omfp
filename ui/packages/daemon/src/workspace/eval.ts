/**
 * Live eval in a workspace host (#396): TypeScript run as the body of an async cordis plugin under the root, with that
 * plugin's `ctx` in scope. The code hands back its value with `return`; the answer is that value (awaited) printed
 * with `Bun.inspect`. Whatever the code registers through `ctx` belongs to the eval's plugin, origin `eval:<name>`
 * (`eval:#<n>` for anonymous evals, which stay until the host restarts). A named eval first disposes the live eval of
 * the same name, undoing all it registered, unless the new code does not even parse.
 *
 * The code is transpiled with `Bun.Transpiler` and its synchronous part runs under `node:vm` with a timeout, so a
 * synchronous endless loop fails the eval while the host and its state survive. Code that loops after an `await` is
 * beyond the vm's reach: the host stops answering and the supervisor's heartbeat restarts it. Static `import`
 * statements do not fit in a function body; the code uses `await import()` instead. Failures (syntax, a throw, the
 * timeout) answer `RpcFailure` `eval_failed`, and leave nothing registered.
 */

import vm from "node:vm";
import type { Context, Fiber } from "cordis";
import type { EvalParams, EvalResult } from "../contracts.ts";
import { RpcFailure } from "../rpc.ts";
import { describeError } from "./errors.ts";
import type { Origins } from "./registry.ts";

/** Error code of an eval that failed. */
export const EVAL_FAILED = "eval_failed";

/** Deadline of an eval's synchronous part when `WorkspaceInit.evalTimeoutMs` is not given (ms). */
export const DEFAULT_EVAL_TIMEOUT_MS = 1000;

/** Where the plugin's context waits for the transpiled code to pick it up; set only while the code starts. */
const CONTEXT_KEY = "__omfpEvalContext";

const transpiler = new Bun.Transpiler({ loader: "ts" });

interface LiveEval {
  fiber: Fiber;
  forget: () => void;
}

/** The plugin of one eval. */
interface EvalPlugin {
  name: string;
  apply(ctx: Context): Promise<void>;
}

/** Runs the evals of one workspace host. */
export class Evaluator {
  private readonly named = new Map<string, LiveEval>();
  /** The last pending replacement of each name: each one waits for the one before, so a name has one live eval. */
  private readonly turns = new Map<string, Promise<void>>();
  private anonymous = 0;

  constructor(
    private readonly root: Context,
    private readonly origins: Origins,
    private readonly timeoutMs: number,
    /** Where an eval's relative paths resolve from: the workspace folder. */
    private readonly dir: string,
  ) {}

  async run({ code, name, activation }: EvalParams, current?: () => string): Promise<EvalResult> {
    const guard = () => {
      if (activation !== undefined && current?.() !== activation)
        throw new RpcFailure(
          "conflict",
          "The workspace changed before this eval. No replacement started. Refresh the tool catalog.",
        );
    };
    guard();
    const origin = name === undefined ? `eval:#${++this.anonymous}` : `eval:${name}`;
    const source = compile(code, origin);
    let outcome: Promise<unknown> = Promise.resolve(undefined);
    let forget = (): void => {};
    const plugin: EvalPlugin = {
      name: origin,
      apply: (ctx: Context) => {
        forget = this.origins.mark(ctx, { label: origin, dir: this.dir });
        outcome = this.start(source, origin, ctx);
        // cordis takes what `apply` resolves to as the plugin's disposer: the eval's value stays out of it.
        return outcome.then(() => {});
      },
    };
    // `replace` hands back the `LiveEval`, not the fiber: a fiber is a thenable, which an async function would await.
    const fiber =
      name === undefined ? this.root.use(plugin) : (await this.replace(name, plugin, () => forget(), guard)).fiber;
    try {
      await fiber;
      return { output: Bun.inspect(await outcome) };
    } catch (error) {
      if (name !== undefined && this.named.get(name)?.fiber === fiber) this.named.delete(name);
      await fiber.dispose();
      forget();
      throw new RpcFailure(EVAL_FAILED, describeError(error));
    }
  }

  /**
   * Disposes the live eval of `name` and starts `plugin` in its place, after every earlier replacement of `name`
   * started its own: of two evals of one name sent together, the later one disposes the earlier one.
   */
  private async replace(name: string, plugin: EvalPlugin, forget: () => void, guard: () => void): Promise<LiveEval> {
    const previous = this.turns.get(name);
    const { promise: installed, resolve: release } = Promise.withResolvers<void>();
    const turn = (previous ?? Promise.resolve()).then(() => installed);
    this.turns.set(name, turn);
    try {
      await previous;
      guard();
      const earlier = this.named.get(name);
      if (earlier) {
        this.named.delete(name);
        await earlier.fiber.dispose();
        earlier.forget();
      }
      const live = { fiber: this.root.use(plugin), forget };
      this.named.set(name, live);
      return live;
    } finally {
      release();
      if (this.turns.get(name) === turn) this.turns.delete(name);
    }
  }

  stage(code: string, origin: string, ctx: unknown) {
    return this.start(compile(code, origin), origin, ctx);
  }

  /** Runs the synchronous part of `source` under the timeout; the promise is the rest. */
  private start(source: string, origin: string, ctx: unknown): Promise<unknown> {
    const scope = globalThis as Record<string, unknown>;
    scope[CONTEXT_KEY] = ctx;
    try {
      return Promise.resolve(vm.runInThisContext(source, { filename: origin, timeout: this.timeoutMs }));
    } catch (error) {
      return Promise.reject(error);
    } finally {
      delete scope[CONTEXT_KEY];
    }
  }
}

/** The JavaScript of `code` as the body of an async function called with the plugin's `ctx`. */
function compile(code: string, origin: string): string {
  try {
    return transpiler.transformSync(`(async function (ctx) {\n${code}\n})(globalThis.${CONTEXT_KEY});`);
  } catch (error) {
    // The first line is the wrapper's: the code's line n is the wrapper's line n + 1.
    const message = describeError(error, ({ line, column }) => `${origin}:${line - 1}:${column}`);
    throw new RpcFailure(EVAL_FAILED, message);
  }
}
