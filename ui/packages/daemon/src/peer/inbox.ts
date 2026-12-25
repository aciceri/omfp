/** DMN-1753. The receiver uses its own scheduler. A repeat reads an existing result. A stop
 * arriving before a dispatch is remembered for the longest admissible lease. */
import { createHash } from "node:crypto";
import { SwarmPlan, type SwarmView } from "@omfp/protocol";
import type { Clock } from "../features/jobs/clock.ts";
import { RpcFailure } from "../rpc.ts";
import type { RunBook } from "../swarm/book.ts";
import { type Dispatcher, lease } from "../swarm/dispatch.ts";
import { channelId, enrolled, type Receive, sameProject } from "./enrollment.ts";
import { type Command, Incoming, type Reply } from "./protocol.ts";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function result(view: SwarmView): Reply {
  const step = view.jobs[0]?.step;
  if (view.mode === "stopped") return { kind: step?.kind === "stopping" ? "stopping" : "stopped" };
  switch (step?.kind) {
    case "working":
    case "queued":
      return { kind: "working" };
    case "done":
      return { kind: "done", text: step.text, ...(view.jobs[0]?.commit && { commit: view.jobs[0].commit }) };
    case "failed":
      return { kind: "failed" };
    case "stopped":
    case "stopping":
      return { kind: step.kind };
    default:
      return { kind: "uncertain" };
  }
}

export class Inbox {
  constructor(
    private readonly dir: string | undefined,
    private readonly clock: Clock,
    private readonly book: RunBook,
    private readonly owner: Dispatcher,
    private readonly workspace: (path: string) => string | undefined,
  ) {}
  receive(rule: Receive, cmd: Command): Reply {
    const workspaceId = this.workspace(rule.workspace);
    if (!workspaceId) return { kind: "declined" };
    const now = this.clock.now();
    const channel = channelId(rule);
    const requestId = cmd.action === "offer" ? "" : digest([channel, cmd.ticket.run, cmd.ticket.thread]).slice(0, 60);
    const entry = requestId ? this.book.find(workspaceId, requestId) : undefined;
    const prior = entry?.incoming;
    if (cmd.action !== "offer") {
      if (
        entry &&
        (!prior ||
          prior.channel !== channel ||
          prior.request.ticket.task !== cmd.ticket.task ||
          cmd.ticket.attempt < prior.request.ticket.attempt)
      )
        return { kind: "declined" };
      if (cmd.action === "stop") {
        if (entry) return result(this.owner.control({ action: "stop", runId: entry.view.runId }));
        return { kind: this.book.withdrawn(requestId, now, now + lease + 60_000) ? "stopped" : "uncertain" };
      }
      if (this.book.withdrawn(requestId, now)) return { kind: "stopped" };
      if (cmd.action === "read" && (!prior || prior.request.ticket.attempt !== cmd.ticket.attempt))
        return { kind: "missing" };
    }
    let approved: ReturnType<typeof enrolled>;
    try {
      approved = enrolled(this.dir, rule);
    } catch (error) {
      if (!(error instanceof RpcFailure)) throw error;
      return { kind: "declined" };
    }
    const { seat, binding } = approved;
    const { identity: i, revision, slots, nodeSlots } = seat;
    const busy = () =>
      this.owner.busy({ name: i.id, node: i.node, account: `${i.kind}:${i.account}`, slots, nodeSlots });
    if (cmd.action === "offer") return { kind: "seat", seat, busy: busy() };
    if (entry && prior) {
      const saved = prior.request.ticket;
      if (
        !sameProject(rule, prior) ||
        saved.run !== cmd.ticket.run ||
        saved.thread !== cmd.ticket.thread ||
        prior.request.grant !== revision
      )
        return { kind: "declined" };
      if (cmd.action === "read") return result(entry.view);
      if (cmd.ticket.attempt === prior.request.ticket.attempt)
        return digest(prior.request) === digest(cmd) ? result(entry.view) : { kind: "declined" };
      if (result(entry.view).kind !== "done" || JSON.stringify(cmd.checkout) !== JSON.stringify(prior.request.checkout))
        return { kind: "declined" };
    }
    if (cmd.action !== "send" || cmd.grant !== revision || cmd.until <= now || cmd.until > now + lease + 60_000)
      return { kind: "declined" };
    if (cmd.checkout && !rule.staging) return { kind: "declined" };
    if (busy()) return { kind: "busy" };
    const incoming = Incoming({ source: rule.source, project: rule.project, channel, request: cmd });
    if (entry) return result(this.owner.follow(entry, incoming));
    const plan = SwarmPlan({
      version: 1,
      requestId,
      workspaceId,
      access: "full",
      slots: 1,
      depth: 0,
      retries: 0,
      pool: [{ name: i.id, offer: revision }],
      tasks: [{ id: cmd.ticket.task, on: i.id, goal: `Assignment from ${rule.source} for ${rule.project}` }],
    });
    return result(
      this.owner.start(
        plan,
        () => [{ member: { name: i.id, kind: "native", identity: i }, revision: binding.revision }],
        undefined,
        incoming,
      ),
    );
  }
}
