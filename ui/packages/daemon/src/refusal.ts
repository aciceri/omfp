/**
 * An unaccepted turn can release its reservation (DMN-1782). Distinguish a local startup refusal from
 * a rejected prompt and from a missing answer. A worker cannot claim a refund by copying error details.
 */
import { isObject } from "@omfp/core";
import { RpcFailure } from "./rpc.ts";

const setup = ["bad_request", "conflict", "unauthorized", "unsupported"] as const;
type Refusal = RpcFailure & { readonly code: (typeof setup)[number] };
export function startupRefusal(error: unknown): error is Refusal {
  return error instanceof RpcFailure && setup.some((code) => error.code === code);
}

class RefusedStart extends RpcFailure {
  readonly refusal: Refusal["code"];
  constructor(error: Refusal) {
    super(
      "thread_failed",
      error.message,
      Object.freeze({ ...(isObject(error.details) && error.details), refusal: error.code }),
    );
    this.refusal = error.code;
  }
}

export function startFailure(error: unknown): RpcFailure {
  // Neither a lost dispatch nor a journal still owned by an earlier turn releases the reservation.
  if (
    startupRefusal(error) &&
    !(isObject(error.details) && (error.details.effect === "unknown" || error.details.previousEffect === "unknown"))
  )
    return new RefusedStart(error);
  return new RpcFailure(
    "thread_failed",
    error instanceof Error ? error.message : String(error),
    error instanceof RpcFailure ? error.details : undefined,
  );
}

const refused = [...setup, "omp_error", "limit_reached"] as const;
export function refusedBeforeSend(
  error: unknown,
): error is RpcFailure & { readonly code: (typeof refused)[number]; readonly details: undefined } {
  return error instanceof RpcFailure && error.details === undefined && refused.some((code) => error.code === code);
}

export function refusal(error: unknown) {
  if (error instanceof RefusedStart) return error.refusal;
  return refusedBeforeSend(error) ? error.code : undefined;
}
