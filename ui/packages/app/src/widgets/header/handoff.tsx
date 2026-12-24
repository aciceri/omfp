/** A handoff is an explicit new conversation in this workspace (UI-1739). */
import type { Handoff, HarnessIdentity, ThreadSummary } from "@omfp/protocol";
import { Button, Dialog, Select, TextArea } from "omfp/kit";
import {
  daemonMessage,
  decodeHarnesses,
  handoffExcerpt,
  handoffThreadId,
  mayHaveRun,
  strings,
  useCall,
  useSupports,
  useThread,
  useThreadActions,
} from "omfp/sdk";
import { useState } from "react";

const { handoff: text, header } = strings.shell;
type Choice = Readonly<{
  id: string;
  label: string;
  meta?: string;
  profile?: HarnessIdentity;
  access: Handoff["access"];
}>;

export function HandoffDialog({ source, close }: { source: ThreadSummary; close: () => void }) {
  const actions = useThreadActions();
  const call = useCall();
  const { workspaceId } = source;
  const list = useCall("harnesses.list", useSupports("harnesses.list") ? { workspaceId } : null);
  const local = decodeHarnesses(list.data);
  const choices: Choice[] =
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
  const [picked, pick] = useState<string>();
  const [prompt, edit] = useState("");
  const conversation = useThread(source.id);
  const [note, setNote] = useState<string>();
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
  const ready = !sending && !unknown && !!selected && !invalid && prompt.trim() !== "";
  async function send() {
    if (!ready || !selected) return;
    const request = {
      sourceThreadId: source.id,
      workspaceId,
      offer: selected.profile ? selected.id : "pi",
      access: selected.access,
      prompt,
    };
    setSending(true);
    setError(undefined);
    try {
      const id = handoffThreadId(await call("harnesses.handoff", request), request, selected.profile);
      if (!id) {
        setUnknown(true);
        return;
      }
      close();
      actions.select(id);
    } catch (cause) {
      if (mayHaveRun(cause)) setUnknown(true);
      else setError(daemonMessage(cause));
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
      title={text.title}
      className="omfp-handoff"
      data-testid="handoff-dialog"
    >
      <p>{text.from(source.harness ? header.profileName(source.harness) : header.pi)}</p>
      <Select
        label={text.destination}
        data-testid="handoff-target"
        wrapOptions
        placeholder={header.chooseAccount}
        selectedKey={selected?.id ?? null}
        items={choices}
        isDisabled={sending || unknown || choices.length === 0}
        onSelectionChange={(key) => pick(key === null ? undefined : String(key))}
      />
      {list.error !== undefined || (list.data !== undefined && !local) ? (
        <p role="alert">{header.profileError}</p>
      ) : null}
      {selected?.profile && <p data-testid="handoff-choice">{header.profileScope(selected.profile)}</p>}
      <p>{text.scope}</p>
      {!prompt && conversation?.state.transcript.length ? (
        <>
          <div className="omfp-handoff__context">
            <Button size="sm" isDisabled={sending || unknown} onPress={() => insert("last")} data-testid="handoff-last">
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
      {selected?.access === "full" && !unknown && <p role="alert">{text.full}</p>}
      {unknown ? <p role="alert">{text.uncertain}</p> : error && <p role="alert">{error}</p>}
      <div className="omfp-dialog__actions">
        <Button variant="quiet" isDisabled={sending} onPress={close}>
          {text.close}
        </Button>
        <Button
          variant={selected?.access === "full" ? "danger" : "primary"}
          isDisabled={!ready}
          onPress={() => void send()}
          data-testid="handoff-send"
        >
          {text.send}
        </Button>
      </div>
    </Dialog>
  );
}
