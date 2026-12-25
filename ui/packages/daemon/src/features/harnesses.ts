/** A workspace-scoped current offer is required to create a native thread (PRT-639, DMN-1735). */
import { createHmac } from "node:crypto";
import { decode, isObject } from "@omfp/core";
import { Handoff, type HarnessCatalog, type ThreadSummary } from "@omfp/protocol";
import type { CallContext, KernelContext, NewThread } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { secret } from "../kernel/ids.ts";
import { machine } from "../native/profiles.ts";
import { piUnavailable } from "../pi/launch.ts";
import { RpcFailure } from "../rpc.ts";
import { type Admission, installHandoffs } from "./handoffs.ts";
import { installSwarms } from "./swarms.ts";

export function installHarnesses(
  k: KernelContext,
  create: (thread: NewThread, params: Params, call: CallContext, admit?: Admission) => Promise<ThreadSummary>,
) {
  const epoch = secret();
  function requireWindow(call: CallContext) {
    if (call.principal.kind !== "window")
      throw new RpcFailure(
        "unauthorized",
        "Only a window can choose a local account. No thread was created. Ask the owner to select a profile.",
      );
  }
  function eligible(workspaceId: string, call: CallContext) {
    requireWindow(call);
    const workspace = k.workspaces.require(workspaceId);
    const { profiles, defaultSwarmAccess, preferred } = machine(k.paths.configDir, workspace.path);
    const offers = profiles.map(({ binding }) => ({
      binding,
      // The window can detect a change without receiving paths, email addresses or a stable fingerprint.
      offer: createHmac("sha256", epoch).update(workspace.id).update(binding.revision).digest("hex"),
    }));
    return { offers, defaultSwarmAccess, preferred };
  }
  function selected(workspaceId: string, requested: string, access: string, call: CallContext) {
    const profile = eligible(workspaceId, call).offers.find((p) => p.offer === requested);
    if (!profile || profile.binding.identity.access !== access)
      throw new RpcFailure(
        "conflict",
        "This account or its access changed. No thread was created. Refresh the profiles and choose again.",
      );
    return profile.binding;
  }
  installSwarms(k, (workspaceId, call) => eligible(workspaceId, call).offers);
  k.methods.define("harnesses.list", (raw, call): HarnessCatalog => {
    const { offers, defaultSwarmAccess, preferred } = eligible(
      new Params("harnesses.list", raw).string("workspaceId"),
      call,
    );
    const first = offers.find((o) => o.binding.identity.id === preferred);
    return {
      ...(first && { defaultOffer: first.offer }),
      profiles: offers.map(({ offer, binding }) => ({ offer, identity: binding.identity })),
      ...(defaultSwarmAccess && { defaultSwarmAccess }),
    };
  });
  k.methods.define("harnesses.create", (raw, call) => {
    const params = new Params("harnesses.create", raw);
    if (
      !isObject(raw) ||
      Object.keys(raw).some(
        (key) => !["workspaceId", "offer", "access", "prompt", "images", "title", "thinkingLevel"].includes(key),
      )
    )
      throw params.invalid("Choose a current offer. Launch settings belong to the daemon.");
    const requested = params.string("offer"),
      access = params.string("access");
    const workspaceId = params.string("workspaceId");
    const thinkingLevel = params.raw("thinkingLevel");
    if (
      thinkingLevel !== undefined &&
      thinkingLevel !== null &&
      (typeof thinkingLevel !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(thinkingLevel))
    )
      throw params.invalid("Choose a valid reasoning level.");
    const harness = selected(workspaceId, requested, access, call);
    const title = params.optionalString("title");
    return create(
      {
        workspaceId,
        client: call.client,
        harness,
        ...(title && { title }),
      },
      params,
      call,
    );
  });
  function begin(
    { workspaceId, offer, access, prompt, context }: Omit<Handoff, "sourceThreadId">,
    call: CallContext,
    origin: { readonly from: string } | { readonly admit: Admission },
  ) {
    if (offer === "pi" && k.options.pi === false) throw piUnavailable();
    return create(
      {
        workspaceId,
        client: call.client,
        ...("from" in origin && { createdBy: { kind: "user", handoffFrom: origin.from } }),
        ...(offer !== "pi" && { harness: selected(workspaceId, offer, access, call) }),
      },
      new Params("from" in origin ? "harnesses.handoff" : "handoffs.start", {
        prompt,
        access,
        context,
      }),
      call,
      "admit" in origin ? origin.admit : undefined,
    );
  }
  installHandoffs(k, (request, call, admit) => begin(request, call, { admit }));
  k.methods.define("harnesses.handoff", (raw, call) => {
    requireWindow(call);
    const input = decode.decodeOrUndefined(Handoff, raw);
    if (!input)
      throw new RpcFailure(
        "bad_request",
        "No handoff started. Select a source, destination and access level and provide up to 65,536 characters of text.",
      );
    return begin(input, call, { from: input.sourceThreadId });
  });
}
