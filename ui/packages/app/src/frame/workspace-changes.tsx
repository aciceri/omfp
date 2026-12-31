/** UI-1790, UI-1792. Nothing subscribes to history. An open review owns one bounded page
 * and its selected revision. A confirmation can only send the proposal whose result was shown.
 */
import { CallError } from "@omfp/client";
import { Button, Icon, TextArea, TextField } from "@omfp/kit";
import {
  type OverlayDelta,
  type OverlayEntry,
  OverlayInspection,
  type OverlayPanel,
  OverlayPreview,
  OverlayProposal,
  type PaletteItem,
} from "@omfp/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { useCall, useSupports } from "../sdk/index.ts";
import { strings } from "../strings/index.ts";
import { SavedPanel } from "../view/overlay-panel.tsx";

const text = strings.shell.overlayHistory;
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
type Trail = readonly string[];
type Read = { readonly data: OverlayInspection; readonly trail: Trail };
type Browse = Read & { readonly page: "list" | "detail" };
type Editor = Read & { readonly page: "editor"; readonly source: string; readonly summary: string };
type Ready = Browse | Editor;
type Review = {
  readonly page: "review";
  readonly origin: Ready;
  readonly proposal: OverlayProposal;
  readonly preview: OverlayPreview;
};
type Page = Ready | Review;

function Value({ item }: { readonly item: PaletteItem | OverlayPanel }) {
  if ("rows" in item) return <SavedPanel panel={item} />;
  return (
    <div className="omfp-history__command">
      <strong>{item.title}</strong>
      <code>
        {item.command}
        {item.args?.map((s) => ` ${JSON.stringify(s)}`).join("")}
      </code>
      {item.shortcuts?.map(({ mode, keys, replaces }) => (
        <div key={`${mode} ${keys}`}>
          <kbd>{keys}</kbd> · {mode}
          {replaces && ` · ${text.replaces} ${replaces}`}
        </div>
      ))}
      {item.pinned && <small>{text.pinned}</small>}
      {item.keywords?.length ? <small>{item.keywords.join(" · ")}</small> : null}
    </div>
  );
}

function Delta({ items }: { readonly items: readonly OverlayDelta[] }) {
  if (!items.length) return <p>{text.noDiff}</p>;
  return (
    <ul className="omfp-history__diff">
      {items.map((change) => {
        const verb = change.after ? (change.before ? "edited" : "added") : "removed";
        return (
          <li key={`${change.kind}:${change.id}`} data-change={verb}>
            <small>
              {text[verb]} · {text[change.kind]}
            </small>
            {change.before && change.after && <small>{text.before}</small>}
            {change.before && <Value item={change.before} />}
            {change.before && change.after && <small>{text.after}</small>}
            {change.after && <Value item={change.after} />}
            <details>
              <summary>{text.more}</summary>
              {change.before && (
                <>
                  <small>{text.before}</small>
                  <pre>{JSON.stringify(change.before, null, 2)}</pre>
                </>
              )}
              {change.after && (
                <>
                  <small>{text.after}</small>
                  <pre>{JSON.stringify(change.after, null, 2)}</pre>
                </>
              )}
            </details>
          </li>
        );
      })}
    </ul>
  );
}
function Author({ entry }: { readonly entry: OverlayEntry }) {
  return (
    <small>
      {text.actor[entry.actor.kind]} ·{" "}
      <time title={new Date(entry.time).toLocaleString()} dateTime={new Date(entry.time).toISOString()}>
        {date.format(entry.time)}
      </time>
    </small>
  );
}
function Repository({ data }: { readonly data: OverlayInspection }) {
  const git = data.repository;
  return (
    <>
      {git.kind === "pending" && <p role="status">{git.reason === "diverged" ? text.diverged : text.pending}</p>}
      <details>
        <summary>{text.repository}</summary>
        <small>{text.location}</small>
        <code>{git.path}</code>
        {git.kind === "synced" && <code>{git.commit}</code>}
      </details>
    </>
  );
}
function focusTitle(heading: HTMLHeadingElement | null) {
  heading?.focus();
}
function conflict(error: unknown) {
  return error instanceof CallError && error.failure.kind === "daemon" && error.failure.error.code === "conflict";
}

export function WorkspaceChanges({
  workspaceId,
  workspace,
}: {
  readonly workspaceId: string;
  readonly workspace: string | undefined;
}) {
  const call = useCall();
  const previewable = useSupports("overlay.preview");
  const editable = useSupports("overlay.edit") && previewable;
  const [page, show] = useState<Page>();
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const active = useRef(false);
  const headingKey = page?.page === "list" ? page.data.history[0]?.revision : page?.page;
  const run = useCallback(async (operation: () => Promise<void>, failure: string) => {
    if (active.current) return;
    active.current = true;
    setWaiting(true);
    setError(undefined);
    setSaved(false);
    try {
      await operation();
    } catch (e) {
      setError(conflict(e) ? text.stale : failure);
    } finally {
      active.current = false;
      setWaiting(false);
    }
  }, []);
  const read = useCallback(
    (trail: Trail = [], revision?: string, draft?: Editor) =>
      run(async () => {
        const before = trail.at(-1);
        const answer = await call("overlay.inspect", {
          workspaceId,
          ...(before && { before }),
          ...(revision && { revision }),
        });
        const data = OverlayInspection(answer);
        if (data.selected.revision !== (revision ?? data.head)) {
          setError(text.loadError);
          return;
        }
        show(draft ? { ...draft, data, trail } : { page: revision ? "detail" : "list", data, trail });
      }, text.loadError),
    [run, call, workspaceId],
  );
  useEffect(() => {
    void read();
  }, [read]);
  const preview = (origin: Ready) =>
    run(async () => {
      let proposal: OverlayProposal;
      try {
        proposal = OverlayProposal({
          workspaceId,
          expected: origin.data.head,
          ...(origin.page === "editor" && origin.summary.trim() && { summary: origin.summary.trim() }),
          change:
            origin.page === "editor"
              ? { kind: "apply", layer: JSON.parse(origin.source) }
              : { kind: "revert", revision: origin.data.selected.revision },
        });
      } catch {
        setError(text.invalid);
        return;
      }
      const result = OverlayPreview(await call("overlay.preview", proposal));
      if (result.head !== proposal.expected || !result.changes.length) {
        setError(text.stale);
        return;
      }
      show({ page: "review", origin, proposal, preview: result });
    }, text.previewError);
  const save = ({ proposal, preview }: Review) =>
    run(async () => {
      const data = OverlayInspection(await call("overlay.edit", proposal));
      if (
        data.selected.parent !== proposal.expected ||
        data.selected.revision !== data.head ||
        JSON.stringify(data.document) !== JSON.stringify(preview.document)
      ) {
        setError(text.failed);
        return;
      }
      show({ page: "list", data, trail: [] });
      setSaved(true);
    }, text.failed);
  const go = (next: Page) => {
    setError(undefined);
    setSaved(false);
    show(next);
  };
  const origin = page?.page === "review" ? page.origin : page;
  const draft = origin?.page === "editor" ? origin : undefined;
  return (
    <div className="omfp-palette__settings omfp-history" aria-busy={waiting}>
      <header>
        <h3 key={headingKey} ref={focusTitle} tabIndex={-1}>
          {text.title}
        </h3>
        <span>{workspace}</span>
        {((!draft && page?.page !== "review") || error) && (
          <Button
            variant="quiet"
            size="sm"
            isDisabled={waiting}
            icon={<Icon name="refresh-cw" />}
            onPress={() => void read([], undefined, draft)}
          >
            {text.retry}
          </Button>
        )}
      </header>
      {error && <p role="alert">{error}</p>}
      {saved && <p role="status">{text.saved}</p>}
      {!page && waiting && <p role="status">{text.loading}</p>}
      {page?.page === "list" && (
        <>
          <div className="omfp-history__controls">
            <small>
              {text.commandCount(page.data.document.actions.length)} ·{" "}
              {text.panelCount(page.data.document.panels.length)}
            </small>
            {editable && (
              <Button
                size="sm"
                variant="quiet"
                isDisabled={waiting}
                onPress={() => go({ ...page, page: "editor", source: "", summary: "" })}
              >
                {text.edit}
              </Button>
            )}
          </div>
          <ol className="omfp-history__list">
            {page.data.history.map((entry) => (
              <li key={entry.revision}>
                <button type="button" disabled={waiting} onClick={() => void read(page.trail, entry.revision)}>
                  <span>{entry.summary}</span>
                  <Author entry={entry} />
                </button>
              </li>
            ))}
          </ol>
          <div className="omfp-history__controls">
            {page.trail.length > 0 && (
              <Button size="sm" variant="quiet" isDisabled={waiting} onPress={() => void read(page.trail.slice(0, -1))}>
                {text.newer}
              </Button>
            )}
            {page.data.before && (
              <Button
                size="sm"
                variant="quiet"
                isDisabled={waiting}
                onPress={() => {
                  if (page.data.before) void read([...page.trail, page.data.before]);
                }}
              >
                {text.older}
              </Button>
            )}
          </div>
          <details>
            <summary>{text.current}</summary>
            <pre>{JSON.stringify(page.data.document, null, 2)}</pre>
          </details>
          <Repository data={page.data} />
        </>
      )}
      {page && page.page !== "list" && page.page !== "review" && (
        <Button variant="quiet" size="sm" isDisabled={waiting} onPress={() => void read(page.trail)}>
          {text.back}
        </Button>
      )}
      {page?.page === "detail" && (
        <>
          <h4>{page.data.selected.summary}</h4>
          <Author entry={page.data.selected} />
          <details>
            <summary>{text.details}</summary>
            <pre>{JSON.stringify(page.data.selected, null, 2)}</pre>
          </details>
          {page.data.selected.parent ? <Delta items={page.data.changes} /> : <p>{text.noUndo}</p>}
          {editable && page.data.selected.parent && page.data.changes.length > 0 && (
            <Button size="sm" isDisabled={waiting} onPress={() => void preview(page)} icon={<Icon name="undo-2" />}>
              {text.undo}
            </Button>
          )}
        </>
      )}
      {page?.page === "editor" && (
        <div className="omfp-history__editor">
          <p>{text.instructions}</p>
          <TextField
            label={text.summary}
            value={page.summary}
            onChange={(summary) => go({ ...page, summary: summary.slice(0, 160) })}
            isReadOnly={waiting}
          />
          <TextArea
            rows={8}
            label={text.layer}
            placeholder={text.example}
            maxLength={131072}
            value={page.source}
            isReadOnly={waiting}
            onChange={(source) => go({ ...page, source })}
          />
          <Button size="sm" isDisabled={waiting || !page.source.trim()} onPress={() => void preview(page)}>
            {text.preview}
          </Button>
        </div>
      )}
      {page?.page === "review" && (
        <>
          <h4>{text.review}</h4>
          <Delta items={page.preview.changes} />
          <div className="omfp-history__controls">
            <Button size="sm" variant="quiet" isDisabled={waiting} onPress={() => go(page.origin)}>
              {text.cancel}
            </Button>
            <Button size="sm" isDisabled={waiting || !editable || error !== undefined} onPress={() => void save(page)}>
              {text.apply}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
