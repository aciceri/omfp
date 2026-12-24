/** UI-1739, UI-1754, UI-1755. A user sends one edited excerpt to another account or a paired inbox. */
import type { Handoff, HandoffIndex, HarnessIdentity, OpenHandoff, ThreadSummary } from "@omfp/protocol";
import { Button, Dialog, Select, TextArea } from "omfp/kit";
import {
  daemonMessage,
  decodeHarnesses,
  handoffAddress,
  handoffExcerpt,
  handoffThreadId,
  mayHaveRun,
  pairedChats,
  receivedHandoff,
  strings,
  useCall,
  useConnection,
  useSupports,
  useThread,
  useThreadActions,
  useThreads,
  useWorkspace,
} from "omfp/sdk";
import { useState } from "react";

const { handoff: text, header } = strings.shell;
type Local = Readonly<{
  id: string;
  label: string;
  meta?: string;
  profile?: HarnessIdentity;
  access: Handoff["access"];
}>;
type Target = HandoffIndex["targets"][number];
type Route = Readonly<{ id: string; label: string; meta: string; target: Target }>;
type Incoming = Extract<OpenHandoff, { kind: "draft" }>;
type Props = ({ source: ThreadSummary; incoming?: never } | { incoming: Incoming; source?: never }) & {
  close: () => void;
};

function Link({
  peer,
  id,
  back = false,
}: {
  peer: Pick<Target, "node" | "origin" | "project">;
  id: string;
  back?: boolean;
}) {
  const name = text.peer(peer.node, peer.project);
  return (
    <a
      className="omfp-handoff__link"
      data-testid="handoff-link"
      href={handoffAddress(peer.origin, id)}
      target="_blank"
      rel="noopener noreferrer"
    >
      {back ? text.back(name) : text.forward(name)}
    </a>
  );
}

/** Both ends of a local continuation remain live. A moved or archived thread leaves the shortcut list. */
function Related({ source, close }: { source: ThreadSummary; close: () => void }) {
  const threads = useThreads();
  const actions = useThreadActions();
  const by = source.provenance.createdBy;
  const origin = by.kind === "user" ? by.handoffFrom : undefined;
  const related = [];
  for (const item of threads.values()) {
    if (item.id === source.id || item.workspaceId !== source.workspaceId || item.archivedAt != null) continue;
    const previous = item.provenance.createdBy;
    if (item.id !== origin && (previous.kind !== "user" || previous.handoffFrom !== source.id)) continue;
    const name = item.title || item.harness?.id || header.pi;
    related.push(
      <Button
        variant="quiet"
        size="sm"
        key={item.id}
        onPress={() => {
          close();
          actions.select(item.id);
        }}
      >
        {item.id === origin ? text.returnTo(name) : text.openLocal(name)}
      </Button>,
    );
  }
  return related.length ? <div className="omfp-handoff__links">{related}</div> : null;
}

export function HandoffDialog({ source, incoming, close }: Props) {
  const actions = useThreadActions();
  const call = useCall();
  const online = useConnection().kind === "connected";
  const workspaceId = (source ?? incoming).workspaceId;
  const { workspace } = useWorkspace(workspaceId);
  const list = useCall("harnesses.list", useSupports("harnesses.list") ? { workspaceId } : null);
  const pairs = useCall(
    "handoffs.list",
    useSupports("handoffs.list") && source ? { workspaceId, threadId: source.id } : null,
  );
  const links = pairs.error === undefined && !pairs.refreshing ? pairedChats(pairs.data) : undefined;
  const local = list.error === undefined ? decodeHarnesses(list.data) : undefined;
  const choices: (Local | Route)[] =
    local?.profiles.map(({ offer, identity }) => ({
      id: offer,
      label: header.profileName(identity),
      meta: header.profileInfo(identity),
      profile: identity,
      access: identity.access,
    })) ?? [];
  if (useSupports("threads.create"))
    choices.push(
      { id: "pi-supervised", label: text.piSupervised, access: "supervised" },
      { id: "pi-full", label: text.piFull, access: "full" },
    );
  for (const target of links?.targets ?? [])
    choices.push({
      id: `to-${target.offer}`,
      target,
      label: text.peer(target.node, target.project),
      meta: text.another,
    });
  const [picked, pick] = useState<string>();
  const [prompt, edit] = useState(incoming?.prompt ?? "");
  const conversation = useThread(source?.id);
  const [note, setNote] = useState<string>();
  const [discard, setDiscard] = useState(false);
  const [attempt, setAttempt] = useState<Readonly<{ id: string; target: Target; prompt: string; sent: boolean }>>();
  function insert(range: "last" | "recent") {
    if (!conversation || prompt || sending || unknown) return;
    const excerpt = handoffExcerpt(conversation.state.transcript, range);
    edit(excerpt.text);
    setNote(!excerpt.text ? text.empty : excerpt.shortened ? text.omitted : undefined);
  }
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const [unknown, setUnknown] = useState(false);
  const selected = choices.find((c) => c.id === picked);
  const invalid = prompt.length > 65536 || prompt.includes("\0");
  const route = selected && "target" in selected ? selected.target : undefined;
  const full = selected && "access" in selected && selected.access === "full";
  const ready = online && !sending && !unknown && !!selected && !invalid && prompt.trim() !== "";
  async function send() {
    if (!ready || !selected) return;
    setSending(true);
    setError(undefined);
    try {
      if ("target" in selected) {
        if (!source) return;
        const { target } = selected;
        const id =
          attempt && attempt.prompt === prompt && attempt.target.offer === target.offer
            ? attempt.id
            : crypto.randomUUID();
        setAttempt({ id, target, prompt, sent: false });
        const receipt = await call("handoffs.send", {
          workspaceId,
          threadId: source.id,
          offer: target.offer,
          prompt,
          id,
        });
        if (receivedHandoff(receipt, id)) setAttempt({ id, target, prompt, sent: true });
        else setError(text.retryDraft);
        return;
      }
      const request = { workspaceId, offer: selected.profile ? selected.id : "pi", access: selected.access, prompt };
      const next = incoming
        ? await call("handoffs.start", { ...request, id: incoming.id, grant: incoming.grant })
        : await call("harnesses.handoff", { ...request, sourceThreadId: source.id });
      const id = handoffThreadId(next, source ? { ...request, sourceThreadId: source.id } : request, selected.profile);
      if (!id) {
        setUnknown(true);
        return;
      }
      close();
      actions.select(id);
    } catch (cause) {
      if (route) setError(mayHaveRun(cause) ? text.retryDraft : daemonMessage(cause));
      else if (mayHaveRun(cause)) setUnknown(true);
      else setError(daemonMessage(cause));
    } finally {
      setSending(false);
    }
  }
  async function dismiss() {
    if (!incoming || sending || unknown) return;
    if (!discard) {
      setDiscard(true);
      return;
    }
    const { id, grant } = incoming;
    setSending(true);
    try {
      if (receivedHandoff(await call("handoffs.dismiss", { id, grant }), id)) close();
      else setError(text.unavailable);
    } catch (cause) {
      setError(daemonMessage(cause));
    } finally {
      setSending(false);
    }
  }
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => {
        if (!open && !sending) close();
      }}
      title={incoming ? text.review : text.title}
      className="omfp-handoff"
      data-testid="handoff-dialog"
    >
      {attempt?.sent ? (
        <>
          <p role="status">{text.sent}</p>
          <Link peer={attempt.target} id={attempt.id} />
          <Button variant="quiet" onPress={close}>
            {text.close}
          </Button>
        </>
      ) : (
        <>
          {source ? (
            <p>{text.from(source.harness ? header.profileName(source.harness) : header.pi)}</p>
          ) : (
            <>
              <strong>{text.from(text.peer(incoming.node, incoming.project))}</strong>
              <p>{incoming.origin}</p>
            </>
          )}
          {source && !prompt && !sending && <Related source={source} close={close} />}
          {links?.links.length ? (
            <div className="omfp-handoff__links">
              {links.links.map((link) => (
                <Link key={link.id} peer={link} id={link.id} back={link.side === "received"} />
              ))}
            </div>
          ) : null}
          <Select
            label={links?.targets.length ? text.target : text.destination}
            data-testid="handoff-target"
            wrapOptions
            placeholder={header.chooseAccount}
            selectedKey={selected?.id ?? null}
            items={choices}
            isDisabled={sending || unknown || choices.length === 0}
            onSelectionChange={(key) => {
              pick(key === null ? undefined : String(key));
              setError(undefined);
              setDiscard(false);
            }}
          />
          {pairs.error !== undefined || (pairs.data !== undefined && !pairs.refreshing && !links) ? (
            <p role="alert">{text.noLinks}</p>
          ) : null}
          {list.error !== undefined || (list.data !== undefined && !local) ? (
            <p role="alert">{header.profileError}</p>
          ) : null}
          {selected && "profile" in selected && selected.profile && (
            <p data-testid="handoff-choice">{header.profileScope(selected.profile)}</p>
          )}
          {route ? (
            <>
              <strong>{route.origin}</strong>
              <p>{text.destinationScope}</p>
            </>
          ) : (
            <p>
              {incoming
                ? text.project(workspace?.name ?? text.untitled)
                : !selected && links?.targets.length
                  ? text.action
                  : text.scope}
            </p>
          )}
          {!prompt && conversation?.state.transcript.length ? (
            <>
              <div className="omfp-handoff__context">
                <Button
                  size="sm"
                  isDisabled={sending || unknown}
                  onPress={() => insert("last")}
                  data-testid="handoff-last"
                >
                  {text.last}
                </Button>
                <Button
                  size="sm"
                  isDisabled={sending || unknown}
                  onPress={() => insert("recent")}
                  data-testid="handoff-recent"
                >
                  {text.recent}
                </Button>
              </div>
              <p>{text.history}</p>
            </>
          ) : null}
          <TextArea
            rows={5}
            label={text.prompt}
            value={prompt}
            onChange={(value) => {
              edit(value);
              if (!value) setNote(undefined);
            }}
            isReadOnly={sending || unknown}
          />
          {note && <p role="status">{note}</p>}
          {invalid && <p role="alert">{text.size}</p>}

          {full && !unknown && <p role="alert">{text.full}</p>}
          {!online && <p role="status">{text.offline}</p>}
          {unknown ? <p role="alert">{text.uncertain}</p> : error && <p role="alert">{error}</p>}
          {incoming && (
            <div className="omfp-handoff__context">
              <Link peer={incoming} id={incoming.id} back />
              <Button
                variant="quiet"
                size="sm"
                isDisabled={!online || sending || unknown}
                onPress={() => void dismiss()}
              >
                {discard ? text.dismissAgain : text.dismiss}
              </Button>
            </div>
          )}
          <div className="omfp-dialog__actions">
            <Button variant="quiet" isDisabled={sending} onPress={close}>
              {text.close}
            </Button>
            <Button
              variant={full ? "danger" : "primary"}
              isDisabled={!ready}
              onPress={() => void send()}
              data-testid="handoff-send"
            >
              {route ? text.sendDraft : text.send}
            </Button>
          </div>
        </>
      )}
    </Dialog>
  );
}
