/** A profile chooses the CLI home and optional identity checks for each admission (DMN-1730, DMN-1733, DMN-1766). */
import { join } from "node:path";
import { isObject } from "@omfp/core";
import type { HarnessIdentity } from "@omfp/protocol";
import { RpcFailure } from "../rpc.ts";
import type { Bridge } from "./bridge.ts";
import { installations } from "./installations.ts";
import type { Invocation } from "./pipe.ts";
import { observe } from "./readiness.ts";

type HarnessKind = HarnessIdentity["kind"];
export function profileStore(kind: HarnessKind, home: string) {
  return join(home, installations[kind].directory);
}

export interface NativeOptions extends Invocation {
  readonly access: "supervised" | "full";
  readonly model?: string;
  readonly thinkingLevel?: string;
  readonly login?: string;
  readonly organization?: string;
  readonly bridge?: Bridge["config"];
  readonly authorize?: () => void;
}

/** A local label selects a profile. Only the installed agent can report its active sign-in (DMN-1733). */
export function admission(
  kind: HarnessKind,
  options: Pick<NativeOptions, "login" | "organization" | "authorize">,
  account: () => Promise<unknown>,
) {
  const organization = installations[kind].organization;
  return async <T>(send: () => T, signal?: AbortSignal) => {
    const active = options.login === undefined ? undefined : await observe(signal, account);
    if (signal?.aborted)
      throw new RpcFailure(
        "conflict",
        "The turn stopped before dispatch. Nothing was sent. Send a new message when ready.",
      );
    if (
      options.login !== undefined &&
      (!isObject(active) ||
        active.email !== options.login ||
        (options.organization !== undefined && (!organization || active[organization] !== options.organization)))
    )
      throw new RpcFailure(
        "unauthorized",
        "The native agent could not confirm the configured sign-in and account. No prompt was sent. Sign in with the expected account in this profile.",
      );
    // No yield between rereading the grant and handing the input to the SDK.
    options.authorize?.();
    return send();
  };
}

/** Explicitly select a CLI home. Ambient provider keys, tokens and daemon settings never select an account. */
export function profileEnvironment(
  kind: HarnessKind,
  { home, store = profileStore(kind, home) }: { readonly home: string; readonly store?: string },
  source: Readonly<Record<string, string | undefined>> = process.env,
) {
  const env: Record<string, string> = { ...installations[kind].privateStorage, HOME: home };
  for (const key of [
    "PATH",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TERM",
    "SHELL",
    "USER",
    "LOGNAME",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
  ]) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  env[installations[kind].variable] = store;
  return Object.freeze(env);
}
