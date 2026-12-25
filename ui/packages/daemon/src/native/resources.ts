/** A native worker owns resources only after acquisition. A failed start and a drain use the same release path (DMN-1781). */
import { isObject } from "@omfp/core";
import { refusedBeforeSend } from "../refusal.ts";
import { RpcFailure } from "../rpc.ts";

/** The current attempt never reached the agent. The older reservation still stands (DMN-1824, PRT-658). */
export class UnresolvedTurn extends RpcFailure {
  constructor(source: "journal" | { readonly waiting: number }) {
    super(
      source === "journal" ? "conflict" : "thread_failed",
      "The previous native turn has an uncertain outcome. No new turn was sent. Check the original session before continuing in a new thread.",
      Object.freeze({ previousEffect: "unknown", ...(source === "journal" ? {} : { waiting: source.waiting }) }),
    );
  }
}

type Resource = "turn" | "session" | "Claude" | "Codex" | "Antigravity" | "bridge" | "journal";
type Issue = Readonly<{ resource: Resource; code: string }>;
const codes = new Set(["EIO", "EACCES", "EPERM", "ENOSPC", "EBUSY", "SQLITE_BUSY", "SQLITE_IOERR"]);

function code(error: unknown) {
  const value: unknown = isObject(error) ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
  return typeof value === "string" && codes.has(value) ? value : "unavailable";
}

class Incomplete extends RpcFailure {
  readonly refused: boolean;
  constructor(
    readonly issues: readonly Issue[],
    primary?: RpcFailure,
  ) {
    const details = primary?.details;
    super(
      primary?.code ?? "thread_failed",
      `${primary ? `${primary.message} ` : ""}Could not finish closing ${issues.map((issue) => issue.resource).join(", ")}. Check the original session before restarting.`,
      Object.freeze({ ...(isObject(details) && details), cleanup: issues }),
    );
    this.refused = nativeRefusal(primary);
  }
}

/** Only this worker's own cleanup may wrap a proven refusal. Wire details cannot release a reservation. */
export function nativeRefusal(error: unknown): error is RpcFailure {
  return refusedBeforeSend(error) || (error instanceof Incomplete && error.refused);
}

export class NativeResources {
  readonly #owned: { resource: Resource; release: () => unknown }[] = [];
  #closing: Promise<readonly Issue[]> | undefined;

  defer(resource: Resource, release: () => unknown) {
    if (this.#closing)
      throw new RpcFailure("internal", "A stopped native worker cannot take another resource. Restart the thread.");
    this.#owned.push({ resource, release });
  }

  async #release() {
    const issues: Issue[] = [];
    for (const { resource, release } of this.#owned.splice(0).reverse()) {
      try {
        await release();
      } catch (error) {
        if (error instanceof Incomplete) issues.push(...error.issues);
        else issues.push(Object.freeze({ resource, code: code(error) }));
      }
    }
    return Object.freeze(issues);
  }

  #retire() {
    if (!this.#closing) {
      const done = Promise.withResolvers<readonly Issue[]>();
      this.#closing = done.promise;
      void this.#release().then(done.resolve, done.reject);
    }
    return this.#closing;
  }

  readonly close = async () => {
    const issues = await this.#retire();
    if (issues.length) throw new Incomplete(issues);
  };

  async failed(cause: unknown): Promise<never> {
    const primary =
      cause instanceof RpcFailure
        ? cause
        : new RpcFailure(
            "thread_failed",
            "The native session could not start. No prompt was sent. Check the profile and transcript storage.",
            Object.freeze({ stage: "startup", code: code(cause) }),
          );
    const issues = await this.#retire();
    if (!issues.length) throw primary;
    throw new Incomplete(
      primary instanceof Incomplete ? Object.freeze([...primary.issues, ...issues]) : issues,
      primary,
    );
  }
}
