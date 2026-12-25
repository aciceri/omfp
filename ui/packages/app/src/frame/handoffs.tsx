/** UI-1756, UI-1759. Keep the route through login and offline startup. Never cache a review text in a widget result. */
import { decode } from "@omfp/core";
import { Button, Dialog } from "@omfp/kit";
import { HandoffId, HandoffInbox, INDEX_TOPIC, type InboxEntry, OpenHandoff } from "@omfp/protocol";
import { useCallback, useEffect, useState } from "react";
import {
  HANDOFF,
  useCall,
  useConnection,
  useHost,
  useSnapshot,
  useSupports,
  useThreadActions,
  useWindowState,
  useWorkspaces,
} from "../sdk/index.ts";
import type { HandoffRoute } from "../sdk/keys.ts";
import { indexLive } from "../sdk/launch-cache.ts";
import { strings } from "../strings/index.ts";
import { HandoffDialog } from "../widgets/header/handoff.tsx";

const text = strings.shell.handoff;
function fragment() {
  const prefix = "#handoff=";
  return location.hash.startsWith(prefix)
    ? decode.decodeOrUndefined(HandoffId, location.hash.slice(prefix.length))
    : undefined;
}
export function HandoffWindow() {
  const [page, show] = useWindowState(HANDOFF);
  const online = useConnection().kind === "connected";
  const supported = useSupports("handoffs.open");
  useEffect(() => {
    const open = () => {
      const id = fragment();
      if (id) show({ id });
    };
    open();
    window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, [show]);
  const close = useCallback(() => {
    if (fragment()) history.replaceState(null, "", location.pathname + location.search);
    show(undefined);
  }, [show]);
  if (!page) return null;
  if (page !== "inbox")
    return <Review key={page.id} route={page} close={close} online={online} supported={supported} />;
  return <Inbox close={close} online={online} open={(entry) => show(Object.freeze(entry))} />;
}

function Inbox({ close, online, open }: { close: () => void; online: boolean; open: (entry: InboxEntry) => void }) {
  const request = useCall("handoffs.inbox", useSupports("handoffs.inbox") && online ? {} : null);
  const inbox = decode.decodeOrUndefined(HandoffInbox, request.data);
  const workspaces = useWorkspaces();
  return (
    <Dialog
      isOpen
      title={text.inbox}
      onOpenChange={(state) => {
        if (!state) close();
      }}
      className="omfp-handoff"
      data-testid="handoff-inbox"
    >
      {!online ? (
        <p>{text.waiting}</p>
      ) : request.refreshing ? (
        <p>{text.loading}</p>
      ) : request.error !== undefined || !inbox ? (
        <p role="alert">{text.unavailable}</p>
      ) : inbox.pending.length === 0 ? (
        <p>{text.emptyInbox}</p>
      ) : (
        inbox.pending.map((d) => (
          <Button key={d.id} variant="quiet" onPress={() => open(d)} data-testid="handoff-pending">
            {text.inboxRow(d.node, d.project, workspaces.get(d.workspaceId)?.name)} ·{" "}
            {new Date(d.at).toLocaleString(undefined, {
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            })}
          </Button>
        ))
      )}
      <div className="omfp-dialog__actions">
        <Button variant="quiet" onPress={close}>
          {text.close}
        </Button>
        <Button isDisabled={request.refreshing || !online} onPress={request.refresh}>
          {text.retry}
        </Button>
      </div>
    </Dialog>
  );
}

function Review({
  route,
  close,
  online,
  supported,
}: {
  route: HandoffRoute;
  close: () => void;
  online: boolean;
  supported: boolean;
}) {
  const { id } = route;
  const { client } = useHost();
  const live = useSnapshot(indexLive);
  const call = useCall();
  const actions = useThreadActions();
  const [draft, setDraft] = useState<Extract<OpenHandoff, { kind: "draft" }>>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    if (!online || !live || !supported || draft || failed) return;
    let current = true;
    void call("handoffs.open", { id }).then(
      (value) => {
        if (!current) return;
        const record = decode.decodeOrUndefined(OpenHandoff, value);
        const { model } = client;
        if (
          !record ||
          record.id !== id ||
          model.connection.kind !== "connected" ||
          model.topic(INDEX_TOPIC)?.sync.kind !== "live" ||
          !model.index.workspaces.has(record.workspaceId) ||
          ("workspaceId" in route &&
            (record.kind !== "draft" ||
              route.project !== record.project ||
              route.node !== record.node ||
              route.workspaceId !== record.workspaceId))
        ) {
          fail(true);
          return;
        }
        if (record.kind === "draft") {
          setDraft(record);
          return;
        }
        const thread = model.index.threads.get(record.threadId);
        if (!thread || thread.workspaceId !== record.workspaceId || thread.archivedAt != null) {
          fail(true);
          return;
        }
        close();
        actions.select(record.threadId);
      },
      () => {
        if (current) fail(true);
      },
    );
    return () => {
      current = false;
    };
  }, [online, live, supported, draft, failed, route, id, client, call, close, actions]);
  if (draft) return <HandoffDialog incoming={draft} close={close} />;
  return (
    <Dialog
      isOpen
      title={text.review}
      className="omfp-handoff"
      onOpenChange={(state) => {
        if (!state) close();
      }}
    >
      {!online ? (
        <p>{text.waiting}</p>
      ) : failed || !supported ? (
        <p role="alert">{text.unavailable}</p>
      ) : (
        <p>{text.loading}</p>
      )}
      <div className="omfp-dialog__actions">
        <Button variant="quiet" onPress={close}>
          {text.close}
        </Button>
        {failed && <Button onPress={() => fail(false)}>{text.retry}</Button>}
      </div>
    </Dialog>
  );
}
