/** UI-1739, UI-1754, UI-1755, UI-1760, UI-1761, UI-1769, UI-1783, UI-1978. A user sends the whole chat or one edited excerpt to another account or a paired inbox. */
import type { Handoff, HandoffIndex, HarnessIdentity, HarnessOption, OpenHandoff, ThreadSummary } from "@omfp/protocol";
import { Button, Checkbox, Dialog, Select, TextArea } from "omfp/kit";
import {
  canReceiveNote,
  copyToChat,
  daemonMessage,
  decodeHarnesses,
  HANDOFF,
  handoffAddress,
  handoffExcerpt,
  handoffThreadId,
  mayHaveRun,
  pairedChats,
  receivedHandoff,
  sameDraft,
  strings,
  useCall,
  useConnection,
  useHost,
  useSupports,
  useThread,
  useThreadActions,
  useThreads,
  useWorkspace,
} from "omfp/sdk";
import { useMemo, useState } from "react";

const { handoff: text, header } = strings.shell;
type Local = Readonly<{
  id: string;
  label: string;
  meta?: string;
  profile?: HarnessIdentity;
  access: Handoff["access"];
}>;
type Target = HandoffIndex["targets"][number];
type Chat = Readonly<{ id: string; label: string; meta: string; thread: ThreadSummary }>;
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

/** Suggest only a change of access. An offer is a choice for the review form, never permission to send. */
function AccessChoice({
  profile,
  profiles,
  select,
}: {
  profile: HarnessIdentity;
  profiles: readonly HarnessOption[];
  select: (offer: string) => void;
}) {
  const mode = profile.access === "full" ? "supervised" : "full";
  const matches = profiles.filter(
    ({ identity: p }) =>
      p.access === mode &&
      p.node === profile.node &&
      p.kind === profile.kind &&
      p.account === profile.account &&
      p.tools === profile.tools &&
      p.checksLogin === profile.checksLogin,
  );
  const only = matches.length === 1 ? matches[0] : undefined;
  return (
    <div data-testid="handoff-access">
      <p>
        {text.linked} {profile.tools === "native" && text.native}
      </p>
      {only ? (
        <Button size="sm" data-testid="access-choice" onPress={() => select(only.offer)}>
          {text.chooseMode(only.identity)}
        </Button>
      ) : (
        <p>{matches.length === 0 ? text.setup(mode) : text.pickMode(mode)}</p>
      )}
    </div>
  );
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
  const local = list.error === undefined && !list.refreshing ? decodeHarnesses(list.data) : undefined;
  const accounts: (Local | Route)[] =
    local?.profiles.map(({ offer, identity }) => ({
      id: offer,
      label: header.profileName(identity),
      meta: header.profileInfo(identity),
      profile: identity,
      access: identity.access,
    })) ?? [];
  if (useSupports("threads.create"))
    accounts.push(
      { id: "pi-supervised", label: text.piSupervised, meta: header.piSignIn, access: "supervised" },
      { id: "pi-full", label: text.piFull, meta: header.piSignIn, access: "full" },
    );
  for (const target of links?.targets ?? [])
    accounts.push({
      id: `to-${target.offer}`,
      target,
      label: text.peer(target.node, target.project),
      meta: text.another,
    });
  const host = useHost();
  const threads = useThreads();
  const [existing, setExisting] = useState(false);
  const targets = useMemo(() => {
    const options: Chat[] = [];
    for (const thread of threads.values()) {
      if (!canReceiveNote(thread, workspaceId, source?.id)) continue;
      if (!existing) return { available: true, chats: [] };
      const meta = thread.harness
        ? header.profileName(thread.harness)
        : (thread.approvalMode ?? "yolo") === "yolo"
          ? text.piFull
          : thread.approvalMode === "always-ask"
            ? text.piSupervised
            : `${header.pi} · ${thread.approvalMode}`;
      options.push({ id: `chat-${thread.id}`, label: thread.title || thread.id, meta, thread });
    }
    return { available: options.length > 0, chats: options.sort((a, b) => b.thread.updatedAt - a.thread.updatedAt) };
  }, [existing, threads, workspaceId, source?.id]);
  const { chats } = targets;
  const choices = existing ? chats : accounts;
  const [picked, pick] = useState<string>();
  const [prompt, edit] = useState(incoming?.prompt ?? "");
  const conversation = useThread(source?.id);
  const [note, setNote] = useState<string>();
  const [whole, setWhole] = useState(true);
  const [discard, setDiscard] = useState(false);
  const [attempt, setAttempt] = useState<Readonly<{ id: string; target: Target; prompt: string; sent: boolean }>>();
  function insert(range: "last" | "recent" | "reply") {
    if (!conversation || sending || unknown) return;
    const excerpt = handoffExcerpt(conversation.state.transcript, range);
    if (excerpt.text) edit(prompt.trim() ? `${prompt.trimEnd()}\n\n${excerpt.text}` : excerpt.text);
    setNote(!excerpt.text ? text.empty : excerpt.shortened ? text.omitted : undefined);
  }
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const [unknown, setUnknown] = useState(false);
  const selected = choices.find((c) => c.id === picked);
  const invalid = prompt.length > 65536 || prompt.includes("\0");
  const route = selected && "target" in selected ? selected.target : undefined;
  const full = selected && "access" in selected && selected.access === "full";
  function choose(id: string | undefined) {
    pick(id);
    setError(undefined);
    setDiscard(false);
  }
  // Only a new thread on this machine can read the record of the chat. Other targets get the text alone.
  const carries = source !== undefined && !existing && !route;
  const ready =
    online && !sending && !unknown && !!selected && !invalid && (prompt.trim() !== "" || (carries && whole));
  async function send() {
    if (!ready || !selected) return;
    setSending(true);
    setError(undefined);
    try {
      if ("thread" in selected) {
        if (incoming) {
          const page = host.window.get(HANDOFF);
          const fresh = await call("handoffs.open", { id: incoming.id });
          if (
            !page ||
            page === "inbox" ||
            page.id !== incoming.id ||
            host.window.get(HANDOFF) !== page ||
            !sameDraft(fresh, incoming)
          ) {
            setError(text.changed);
            return;
          }
        }
        const copied = copyToChat(host, selected.thread, prompt, source?.id);
        if (copied !== "copied") {
          setError(text[copied]);
          return;
        }
        close();
        actions.select(selected.thread.id);
        return;
      }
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
      const request = {
        workspaceId,
        offer: selected.profile ? selected.id : "pi",
        access: selected.access,
        prompt: prompt.trim() ? prompt : text.resume,
      };
      const next = incoming
        ? await call("handoffs.start", { ...request, id: incoming.id, grant: incoming.grant })
        : await call("harnesses.handoff", {
            ...request,
            sourceThreadId: source.id,
            ...(whole && { context: "chat" as const }),
          });
      const id = handoffThreadId(next, source ? { ...request, sourceThreadId: source.id } : request, selected.profile);
      if (!id) {
        setUnknown(true);
        return;
      }
      close();
      actions.select(id);
    } catch (cause) {
      if ("thread" in selected) setError(text.recheck);
      else if (route) setError(mayHaveRun(cause) ? text.retryDraft : daemonMessage(cause));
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
      {source?.harness &&
      online &&
      !prompt &&
      !picked &&
      !attempt &&
      !existing &&
      (list.refreshing || pairs.refreshing) ? (
        <>
          <p role="status">{text.loading}</p>
          <Button variant="quiet" onPress={close}>
            {text.close}
          </Button>
        </>
      ) : attempt?.sent ? (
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
          {source?.harness && online && !existing && !selected && !unknown && !sending && local && (
            <AccessChoice profile={source.harness} profiles={local.profiles} select={choose} />
          )}
          {source && !prompt && !sending && <Related source={source} close={close} />}
          {links?.links.length ? (
            <div className="omfp-handoff__links">
              {links.links.map((link) => (
                <Link key={link.id} peer={link} id={link.id} back={link.side === "received"} />
              ))}
            </div>
          ) : null}
          {(existing || targets.available) && (
            <Button
              data-testid="handoff-existing"
              size="sm"
              variant="quiet"
              isDisabled={sending || unknown}
              onPress={() => {
                setExisting(!existing);
                pick(undefined);
                setError(undefined);
                setDiscard(false);
              }}
            >
              {existing ? text.newChat : text.existing}
            </Button>
          )}
          <Select
            label={existing ? text.chat : links?.targets.length ? text.target : text.destination}
            data-testid="handoff-target"
            wrapOptions
            placeholder={existing ? text.chooseChat : header.chooseAccount}
            {...(existing &&
              chats.length > 8 && {
                search: {
                  label: text.searchChat,
                  results: (query: string) =>
                    chats.filter((c) => `${c.label} ${c.meta}`.toLowerCase().includes(query.trim().toLowerCase())),
                },
              })}
            selectedKey={selected?.id ?? null}
            items={choices}
            isDisabled={sending || unknown || choices.length === 0}
            onSelectionChange={(key) => choose(key === null ? undefined : String(key))}
          />
          {!existing && (pairs.error !== undefined || (pairs.data !== undefined && !pairs.refreshing && !links)) ? (
            <p role="alert">{text.noLinks}</p>
          ) : null}
          {!existing && (list.error !== undefined || (list.data !== undefined && !list.refreshing && !local)) ? (
            <p role="alert">{header.profileError}</p>
          ) : null}
          {selected && "profile" in selected && selected.profile && (
            <p data-testid="handoff-choice">{header.profileScope(selected.profile)}</p>
          )}
          {existing ? (
            <>
              {selected && "thread" in selected && <p>{selected.meta}</p>}
              <p>
                {text.place} {incoming && text.keep}
              </p>
            </>
          ) : route ? (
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
          {carries && (
            <>
              <Checkbox
                data-testid="handoff-whole"
                isSelected={whole}
                isDisabled={sending || unknown}
                onChange={setWhole}
              >
                {text.whole}
              </Checkbox>
              <p role={whole ? undefined : "status"}>{whole ? text.wholeHint : text.textOnly}</p>
            </>
          )}
          {(!prompt || !carries) && conversation?.state.transcript.length ? (
            <>
              <div className="omfp-handoff__context">
                <Button
                  size="sm"
                  isDisabled={sending || unknown}
                  onPress={() => insert("reply")}
                  data-testid="handoff-reply"
                >
                  {text.reply}
                </Button>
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
              setDiscard(false);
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
              {existing ? text.copyChat : route ? text.sendDraft : text.send}
            </Button>
          </div>
        </>
      )}
    </Dialog>
  );
}
