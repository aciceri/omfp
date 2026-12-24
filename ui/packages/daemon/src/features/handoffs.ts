/** PRT-654, DMN-1803. Only a local window can read the inbox, send a draft or choose an account to start one. */
import { lstatSync, realpathSync } from "node:fs";
import { decode } from "@omfp/core";
import {
  ChatSource,
  DismissDraft,
  HandoffInbox,
  HandoffIndex,
  HandoffRef,
  OpenHandoff,
  SendDraft,
  StartDraft,
  type ThreadSummary,
} from "@omfp/protocol";
import { type Draft, expires, Mailbox, unavailable } from "../handoff/mailbox.ts";
import { deliver, type Pairing, paired, pathName, receive, stamp } from "../handoff/pairing.ts";
import type { CallContext, KernelContext } from "../kernel/context.ts";
import { secret } from "../kernel/ids.ts";
import { reasonOf } from "../operator.ts";
import { RpcFailure } from "../rpc.ts";
import { systemClock } from "./jobs/clock.ts";

/** Called after any wait for workspace defaults, immediately before synchronous thread creation. */
export type Admission = () => {
  readonly attach: (threadId: string) => void;
  readonly rollback: (threadId: string) => void;
};

export function installHandoffs(
  k: KernelContext,
  start: (request: decode.Of<typeof StartDraft>, call: CallContext, admit: Admission) => Promise<ThreadSummary>,
) {
  const epoch = secret();
  const { configDir } = k.paths;
  const box = new Mailbox(k.store, k.options.clock ?? systemClock);
  k.onStop(() => box.close());
  function input<T>(call: CallContext, decoder: decode.Decoder<T>, raw: unknown): T {
    if (call.principal.kind !== "window")
      throw new RpcFailure("unauthorized", "Only a window can manage handoffs. Open the project in omfp.");
    const value = decode.decodeOrUndefined(decoder, raw);
    if (!value)
      throw new RpcFailure(
        "bad_request",
        "No handoff action was taken. Check the link, account and text, then try again.",
      );
    return value;
  }
  const current = (link: Pairing, workspaceId: string) => {
    const path = k.workspaces.get(workspaceId)?.path;
    if (path !== link.workspace) return false;
    try {
      return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true && realpathSync(path) === path;
    } catch (cause) {
      // A detached checkout is absent from the eligible set, independently of other projects.
      const reason = reasonOf(cause);
      if (["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes(reason)) return false;
      throw new RpcFailure(
        "conflict",
        "Cannot check a paired workspace. Check the disk and folder permissions, then reopen the inbox.",
        { reason },
      );
    }
  };
  function connection(workspaceId: string, revision: string, links = paired(configDir)) {
    return links.find((l) => l.revision === revision && current(l, workspaceId));
  }
  function source({ workspaceId, threadId }: decode.Of<typeof ChatSource>) {
    if (k.threads.get(threadId)?.row.workspaceId !== workspaceId) unavailable();
    return paired(configDir).filter((l) => current(l, workspaceId));
  }
  const offer = (link: Pairing, workspaceId: string) => stamp(epoch, "send", workspaceId, link.revision);
  const grant = (draft: Draft) => stamp(epoch, "review", draft.id, draft.grantKey, draft.revision);
  function reviewed({ id, grant: key }: decode.Of<typeof DismissDraft>) {
    const d = box.get(id);
    if (d?.state !== "draft" || grant(d) !== key || !connection(d.workspaceId, d.revision)) unavailable();
    return d;
  }

  k.http.route(
    pathName,
    receive(configDir, (link, id, prompt) => {
      const workspace = k.workspaces.list().find((w) => w.path === link.workspace);
      if (!workspace || !current(link, workspace.id)) unavailable();
      box.record(link, workspace.id, id, prompt);
    }),
  );

  k.methods.define("handoffs.list", (raw, call) => {
    const request = input(call, ChatSource, raw);
    const links = source(request);
    return HandoffIndex({
      targets: links.map((link) => ({ ...link.peer, offer: offer(link, request.workspaceId) })),
      links: box.links(request.workspaceId, request.threadId).flatMap(({ id, revision, state, at }) => {
        const link = links.find((l) => l.revision === revision);
        return link ? [{ ...link.peer, id, at, side: state }] : [];
      }),
    });
  });
  let active = 0;
  k.methods.define("handoffs.send", async (raw, call) => {
    const req = input(call, SendDraft, raw);
    const { workspaceId, threadId, id, prompt } = req;
    const link = source(req).find((l) => offer(l, workspaceId) === req.offer);
    if (!link)
      throw new RpcFailure(
        "conflict",
        "The pairing changed. Nothing was sent. Refresh the destinations and choose again.",
      );
    if (active >= 16)
      throw new RpcFailure("limit_reached", "Too many handoffs are in flight. Nothing was sent. Try again shortly.");
    if (!box.record(link, workspaceId, id, prompt, threadId)) {
      active++;
      try {
        await deliver(link, id, prompt);
      } finally {
        active--;
      }
      box.confirmed(id, link.revision);
      if (!connection(workspaceId, link.revision) || k.threads.get(threadId)?.row.workspaceId !== workspaceId)
        throw new RpcFailure(
          "conflict",
          "The other machine received the draft, but the link changed. Open the other machine’s inbox to review it.",
        );
    }
    return HandoffRef({ id });
  });
  const empty = decode.exact(decode.struct({}));
  k.methods.define("handoffs.inbox", (raw, call) => {
    input(call, empty, raw);
    const links = paired(configDir);
    return HandoffInbox({
      paired: links.length > 0,
      pending: box.pending().flatMap(({ id, revision, workspaceId, at }) => {
        const link = connection(workspaceId, revision, links);
        return link ? [{ id, node: link.peer.node, project: link.peer.project, workspaceId, at }] : [];
      }),
    });
  });
  k.methods.define("handoffs.open", (raw, call) => {
    const { id } = input(call, HandoffRef, raw);
    const row = box.get(id);
    if (!row || row.state === "closed") unavailable();
    const { workspaceId } = row;
    const link = connection(workspaceId, row.revision);
    if (!link) unavailable();
    if (row.state === "draft")
      return OpenHandoff({
        kind: "draft",
        ...link.peer,
        id,
        workspaceId,
        prompt: row.prompt,
        grant: grant(row),
        expiresAt: expires(row),
      });
    if (k.threads.get(row.threadId)?.row.workspaceId !== workspaceId) unavailable();
    return OpenHandoff({ kind: "thread", id, workspaceId, threadId: row.threadId });
  });
  k.methods.define("handoffs.dismiss", (raw, call) => {
    const draft = reviewed(input(call, DismissDraft, raw));
    box.finish(draft, null);
    return HandoffRef({ id: draft.id });
  });
  k.methods.define("handoffs.start", (raw, call) => {
    const request = input(call, StartDraft, raw);
    if (reviewed(request).workspaceId !== request.workspaceId) unavailable();
    return start(request, call, () => {
      const draft = reviewed(request);
      return { attach: (threadId) => box.finish(draft, threadId), rollback: (threadId) => box.reopen(draft, threadId) };
    });
  });
}
