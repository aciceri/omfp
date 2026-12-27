/** PRT-641, DMN-1742. A window selects accounts once. All subsequent dispatches consume that run's original grants. */
import { decode } from "@omfp/core";
import { ProfileName, SwarmControl, SwarmPlan, SwarmWorkspace } from "@omfp/protocol";
import type { Binding } from "../agent/binding.ts";
import { callTask, taskMethod } from "../agent/tasks.ts";
import type { CallContext, KernelContext } from "../kernel/context.ts";
import { channel, route } from "../peer/channel.ts";
import { withPeers } from "../peer/fleet.ts";
import { Inbox } from "../peer/inbox.ts";
import { Peers } from "../peer/pool.ts";
import { piUnavailable } from "../pi/launch.ts";
import { RpcFailure } from "../rpc.ts";
import { type Enrollment, RunBook } from "../swarm/book.ts";
import { checkouts } from "../swarm/checkout.ts";
import { Dispatcher } from "../swarm/dispatch.ts";
import { localFleet } from "../swarm/local.ts";
import { Targets } from "../swarm/targets.ts";
import { DEFAULT_MAX_DEPTH } from "../workspace/settings.ts";
import { systemClock } from "./jobs/clock.ts";

const read = decode.exact(decode.struct({ runId: ProfileName }));
const list = decode.exact(decode.struct({ workspaceId: SwarmWorkspace, before: decode.optional(ProfileName) }));

function input<T>(call: CallContext, parse: decode.Decoder<T>, raw: unknown): T {
  if (call.principal.kind !== "window")
    throw new RpcFailure(
      "unauthorized",
      "Only a window can choose and manage a swarm. Nothing changed. Ask the owner to open the run.",
    );
  const value = decode.decodeOrUndefined(parse, raw);
  if (value === undefined)
    throw new RpcFailure(
      "bad_request",
      "This swarm request is incomplete or invalid. Nothing changed. Check the version, access, pool, task IDs and limits.",
    );
  return value;
}

type Offers = (
  workspaceId: string,
  call: CallContext,
) => readonly { readonly offer: string; readonly binding: Binding }[];
export function installSwarms(k: KernelContext, offers: Offers) {
  const book = new RunBook(k.store);
  const targets = new Targets(k.paths.configDir);
  const clock = k.options.clock ?? systemClock;
  const peers = new Peers(k.paths.configDir, clock);
  const project = (raw: unknown, call: CallContext) => {
    const { workspaceId } = input(call, decode.exact(decode.struct({ workspaceId: SwarmWorkspace })), raw);
    return k.workspaces.require(workspaceId).path;
  };
  k.methods.define("swarms.targets", (raw, call) => targets.list(project(raw, call)));
  k.methods.define("swarms.offers", (raw, call) => peers.list(project(raw, call)));
  const copies = checkouts(k, targets);
  const fleet = withPeers(localFleet(k, copies), peers, copies, clock);
  const dispatch = new Dispatcher(book, fleet, clock, (cause) => {
    const code = cause instanceof RpcFailure ? cause.code : "internal";
    k.log(`Swarm dispatch failed (${code}). Check the saved run and outstanding receipts before resuming.`);
  });
  const inbox = new Inbox(
    k.paths.configDir,
    clock,
    book,
    dispatch,
    (cwd) => k.workspaces.list().find((w) => w.path === cwd)?.id,
  );
  k.http.route(
    route,
    channel(k.paths.configDir, (rule, cmd) => inbox.receive(rule, cmd)),
  );
  k.onStop(() => dispatch.close());
  k.methods.define(taskMethod, (raw, call) => {
    const permit = call.principal.kind === "agent" ? k.threads.get(call.principal.threadId)?.permit : undefined;
    const cmd = decode.decodeOrUndefined(decode.exact(decode.struct({ name: decode.str, args: decode.object })), raw);
    if (!cmd) throw new RpcFailure("bad_request", "This tool needs a name and arguments. Nothing ran. Check the call.");
    return callTask(permit, cmd.name, cmd.args);
  });
  k.threads.onEvent((thread, event) => {
    if (!thread.row.swarmId && (event.kind === "process" || thread.state.settled)) dispatch.wake();
  });
  k.methods.define("swarms.start", async (raw, call) => {
    const plan = input(call, SwarmPlan, raw);
    const choice = plan.target;
    const workspace = k.workspaces.require(plan.workspaceId);
    await workspace.started();
    return dispatch.start(
      plan,
      () => {
        const limit = workspace.settings().agents?.maxDepth ?? DEFAULT_MAX_DEPTH;
        if (plan.depth > limit)
          throw new RpcFailure(
            "limit_reached",
            `This workspace permits ${limit} levels below the coordinator. No swarm started. Choose a shallower plan.`,
          );
        const allowed = plan.pool.some((p) => p.offer !== "pi") ? offers(plan.workspaceId, call) : [];
        return plan.pool.map(({ name, offer }): Enrollment => {
          if (offer === "pi") {
            if (k.options.pi === false) throw piUnavailable();
            return { member: { name, kind: "pi" } };
          }
          const profile = allowed.find((p) => p.offer === offer)?.binding;
          if (!profile && plan.access === "full") {
            const remote = peers.enroll(workspace.path, name, offer);
            if (remote && name === plan.repairOn)
              throw new RpcFailure(
                "bad_request",
                "Repairs need the reviewed commits on the originating machine. Nothing started. Select a local repair account.",
              );
            if (remote && choice && !remote.peer.staging)
              throw new RpcFailure(
                "conflict",
                "This remote account needs private Git staging at both ends. Nothing started. Choose an eligible profile or omit delivery.",
              );
            if (remote) return remote;
          }
          if (!profile || profile.identity.access !== plan.access)
            throw new RpcFailure(
              "conflict",
              "A selected profile or its access changed. No swarm started. Refresh the accounts and choose again.",
            );
          return { member: { kind: "native", name, identity: profile.identity }, revision: profile.revision };
        });
      },
      choice ? () => targets.admit(workspace.path, choice) : undefined,
    );
  });
  k.methods.define("swarms.get", (raw, call) => dispatch.read(input(call, read, raw).runId));
  k.methods.define("swarms.list", (raw, call) => {
    const { workspaceId, before } = input(call, list, raw);
    return { runs: book.list(workspaceId, before) };
  });
  k.methods.define("swarms.control", (raw, call) => dispatch.control(input(call, SwarmControl, raw)));
}
