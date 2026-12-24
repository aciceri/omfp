/** A workspace-scoped current offer is required to create a native thread (PRT-639, DMN-1735). */
import { createHmac } from "node:crypto";
import { isObject } from "@omfp/core";
import type { HarnessCatalog, ThreadSummary } from "@omfp/protocol";
import type { CallContext, KernelContext, NewThread } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { secret } from "../kernel/ids.ts";
import { loadProfiles } from "../native/profiles.ts";
import { RpcFailure } from "../rpc.ts";
import { installSwarms } from "./swarms.ts";

export function installHarnesses(
  k: KernelContext,
  create: (thread: NewThread, params: Params, call: CallContext) => Promise<ThreadSummary>,
) {
  const epoch = secret();
  function eligible(workspaceId: string, call: CallContext) {
    if (call.principal.kind !== "window")
      throw new RpcFailure(
        "unauthorized",
        "Only a window can choose a local account. No thread was created. Ask the owner to select a profile.",
      );
    const workspace = k.workspaces.require(workspaceId);
    return loadProfiles(k.paths.configDir, workspace.path).map(({ binding }) => ({
      binding,
      // The window can detect a change without receiving paths, email addresses or a stable fingerprint.
      offer: createHmac("sha256", epoch).update(workspace.id).update(binding.revision).digest("hex"),
    }));
  }
  installSwarms(k, eligible);
  k.methods.define("harnesses.list", (raw, call): HarnessCatalog => {
    const profiles = eligible(new Params("harnesses.list", raw).string("workspaceId"), call).map(
      ({ offer, binding }) => ({
        offer,
        identity: binding.identity,
      }),
    );
    return { profiles };
  });
  k.methods.define("harnesses.create", (raw, call) => {
    const params = new Params("harnesses.create", raw);
    if (
      !isObject(raw) ||
      Object.keys(raw).some((key) => !["workspaceId", "offer", "access", "prompt", "images", "title"].includes(key))
    )
      throw params.invalid("Choose a current offer. Launch settings belong to the daemon.");
    const requested = params.string("offer"),
      access = params.string("access");
    const profile = eligible(params.string("workspaceId"), call).find((p) => p.offer === requested);
    if (!profile || profile.binding.identity.access !== access)
      throw new RpcFailure(
        "conflict",
        "This account or its access changed. No thread was created. Refresh the profiles and choose again.",
      );
    const title = params.optionalString("title");
    return create(
      {
        workspaceId: params.string("workspaceId"),
        client: call.client,
        harness: profile.binding,
        ...(title && { title }),
      },
      params,
      call,
    );
  });
}
