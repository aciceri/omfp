/**
 * Protocol errors of the kernel's methods: handlers throw `RpcFailure(code, message)` with a protocol `ErrorCode`, and
 * the connection turns whatever was thrown into the response's `ErrorBody`. Failures coming back from a host keep
 * their code when it is a protocol one (the host chose it); the supervisor's own (`deadline`, `host_restarted`,
 * `closed`) become the caller's code. Also the small param checks of the methods, answering `bad_request`.
 */

import type { ErrorBody, ErrorCode } from "@omfp/protocol";
import { RpcFailure } from "../rpc.ts";

const ERROR_CODES: Record<ErrorCode, true> = {
  unauthorized: true,
  bad_request: true,
  not_found: true,
  conflict: true,
  already_resolved: true,
  limit_reached: true,
  version_mismatch: true,
  thread_failed: true,
  git_error: true,
  internal: true,
  omp_error: true,
};

function isErrorCode(code: string): code is ErrorCode {
  return Object.hasOwn(ERROR_CODES, code);
}

/**
 * An error answered with exactly this body, `details` included (e.g. the thread a failed first prompt created). It is
 * an `RpcFailure`, so a host calling through `kernel.call` gets its code and details too.
 */
export class ProtocolError extends RpcFailure {
  constructor(readonly body: ErrorBody) {
    super(body.code, body.message, body.details);
    this.name = "ProtocolError";
  }
}

/** The `ErrorBody` of a thrown value. */
export function toErrorBody(error: unknown): ErrorBody {
  if (error instanceof ProtocolError) return error.body;
  if (error instanceof RpcFailure) {
    if (!isErrorCode(error.code)) return { code: "internal", message: `${error.code}: ${error.message}` };
    // A host's failure keeps its details across the port, as the window sees the same error from the kernel.
    return error.details === undefined
      ? { code: error.code, message: error.message }
      : { code: error.code, message: error.message, details: error.details };
  }
  return { code: "internal", message: error instanceof Error ? error.message : String(error) };
}

/** A failure of a host call as an error of the protocol: protocol codes pass, the supervisor's become `code`. */
export function hostFailure(error: unknown, code: ErrorCode): RpcFailure {
  if (!(error instanceof RpcFailure))
    return new RpcFailure(code, error instanceof Error ? error.message : String(error));
  // The supervisor's own failure keeps its details: whether what was asked may have been done (PRT-635).
  return isErrorCode(error.code) ? error : new RpcFailure(code, error.message, error.details);
}

/** Reads the params of one method, failing with `bad_request` naming the method. */
export class Params {
  readonly #value: Record<string, unknown>;

  constructor(
    private readonly method: string,
    value: unknown,
    /** The key path of a nested object, e.g. `workspace.`. */
    private readonly path = "",
  ) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw this.invalid(path === "" ? "params must be an object" : `\`${path.slice(0, -1)}\` must be an object`);
    }
    this.#value = value as Record<string, unknown>;
  }

  /** A required string. */
  string(key: string): string {
    const value = this.#value[key];
    if (typeof value !== "string") throw this.invalid(`\`${this.path}${key}\` must be a string`);
    return value;
  }

  /** A string, or `undefined` when absent or `null`. */
  optionalString(key: string): string | undefined {
    const value = this.#value[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") throw this.invalid(`\`${this.path}${key}\` must be a string`);
    return value;
  }

  /** A boolean, or `undefined` when absent or `null`. */
  optionalBoolean(key: string): boolean | undefined {
    const value = this.#value[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "boolean") throw this.invalid(`\`${this.path}${key}\` must be a boolean`);
    return value;
  }

  /** A finite number, or `undefined` when absent or `null`. */
  optionalNumber(key: string): number | undefined {
    const value = this.#value[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value))
      throw this.invalid(`\`${this.path}${key}\` must be a number`);
    return value;
  }

  /** An object, or `undefined` when absent or `null`. */
  optionalObject(key: string): Params | undefined {
    const value = this.#value[key];
    return value === undefined || value === null ? undefined : new Params(this.method, value, `${this.path}${key}.`);
  }

  /** Any value, as sent. */
  raw(key: string): unknown {
    return this.#value[key];
  }

  has(key: string): boolean {
    return this.#value[key] !== undefined;
  }

  invalid(why: string): RpcFailure {
    return new RpcFailure("bad_request", `invalid params for \`${this.method}\`: ${why}`);
  }
}
