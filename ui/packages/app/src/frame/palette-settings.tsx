/** UI-1778. Inspect the active overlay without evaluating an argument or a tool call. */
import { Button, Icon, Kbd, Select, TextArea } from "@omfp/kit";
import { useLayoutEffect, useRef, useState } from "react";
import { keyLabel } from "../keymap/keymap.ts";
import { preparePaletteRequest } from "../sdk/actions.ts";
import { presetOf } from "../sdk/commands.ts";
import {
  canReceiveNote,
  decodeHarnesses,
  SELECTED_THREAD,
  useCall,
  useHost,
  useSupports,
  useThreadSummary,
  useWindowState,
} from "../sdk/index.ts";
import { strings } from "../strings/index.ts";
import type { PaletteProps } from "./commands-sheet.tsx";

const text = strings.shell.palette;

export function PaletteSettings({
  state,
  workspaceId,
  onClose,
  onChanges,
  standalone,
}: Pick<PaletteProps, "state" | "workspaceId" | "standalone"> & {
  readonly onClose: () => void;
  readonly onChanges: () => void;
}) {
  const { commands } = useHost();
  const { palette, blocked, invalid } = state;
  const supported = useSupports("palette.edit");
  const changes = useSupports("overlay.inspect");
  const call = useCall();
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState(false);
  const active = new Set(
    commands
      .list()
      .map(presetOf)
      .map((a) => a?.id),
  );
  const undo = async () => {
    if (!workspaceId || !palette?.canUndo || !supported || waiting) return;
    setWaiting(true);
    setError(false);
    try {
      await call("palette.edit", { workspaceId, expected: palette.revision, change: { kind: "undo" } });
    } catch {
      setError(true);
    } finally {
      setWaiting(false);
    }
  };
  return (
    <div className="omfp-palette__settings">
      <h3>{text.customize}</h3>
      {workspaceId && changes && (
        <Button variant="quiet" size="sm" onPress={onChanges}>
          {strings.shell.overlayHistory.title}
        </Button>
      )}
      {invalid ? (
        <p role="alert">{text.damaged}</p>
      ) : !workspaceId || !supported ? (
        <p>{text.old}</p>
      ) : (
        <>
          {error && <p role="alert">{text.saveError}</p>}
          {palette?.actions.length ? (
            palette.actions.map((a) => {
              const available = active.has(a.id);
              return (
                <div key={a.id} className="omfp-palette__action">
                  <strong>{a.title}</strong>
                  <code>{[a.command, ...(a.args ?? []).map((v) => JSON.stringify(v))].join(" ")}</code>
                  {!available && <span className="omfp-palette__issue">{text.unavailable}</span>}
                  {a.shortcuts?.map((shortcut) => {
                    const issue = blocked.find((b) => b.action.id === a.id && b.shortcut === shortcut);
                    return (
                      <div key={shortcut.mode + shortcut.keys}>
                        <Kbd>{keyLabel(shortcut.keys)}</Kbd> {shortcut.mode}
                        {issue && (
                          <span className="omfp-palette__issue">
                            {" "}
                            · {text.blocked} · {issue.conflict ? text.occupied(issue.conflict.command) : text.moved}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })
          ) : (
            <p>{text.none}</p>
          )}
          {palette?.canUndo && (
            <Button size="sm" isDisabled={waiting} onPress={() => void undo()} icon={<Icon name="undo-2" />}>
              {text.undo}
            </Button>
          )}
          {standalone ? (
            <p>{text.instructions}</p>
          ) : (
            <PaletteRequest key={workspaceId} workspaceId={workspaceId} close={onClose} />
          )}
        </>
      )}
      <p>{text.hotkeys}</p>
    </div>
  );
}

/** UI-1784. User-selected destination, with no silent fallback to a different profile. */
function PaletteRequest({ workspaceId, close }: { readonly workspaceId: string; readonly close: () => void }) {
  const host = useHost();
  const [id] = useWindowState(SELECTED_THREAD);
  const thread = useThreadSummary(id);
  const here =
    thread && canReceiveNote(thread, workspaceId) && (!thread.harness || thread.harness.tools === "omfp")
      ? thread
      : undefined;
  const { header, handoff } = strings.shell;
  const pi = useSupports("threads.create");
  const list = useSupports("harnesses.list");
  const native = useSupports("harnesses.create") && list;
  const catalog = useCall("harnesses.list", native ? { workspaceId } : null);
  const call = useCall();
  const active = useRef(false);
  const [checking, setChecking] = useState(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const profiles =
    catalog.error === undefined && !catalog.refreshing ? decodeHarnesses(catalog.data)?.profiles : undefined;
  const [pick, choose] = useState<string | undefined>(() => (here ? "current" : undefined));
  const [request, type] = useState("");
  const [error, setError] = useState<string>();
  const destinations = [
    ...(here
      ? [
          {
            id: "current",
            label: text.thisChat(
              here.harness
                ? header.profileName(here.harness)
                : here.approvalMode === undefined || here.approvalMode === null || here.approvalMode === "yolo"
                  ? handoff.piFull
                  : `${header.pi} · ${here.approvalMode}`,
            ),
            target: { kind: "current", thread: here } as const,
          },
        ]
      : []),
    ...(pi
      ? [
          {
            id: "pi",
            label: text.newChat(handoff.piFull),
            meta: header.piSignIn,
            target: { kind: "new", profile: "pi" } as const,
          },
        ]
      : []),
    ...(profiles ?? [])
      .filter((p) => p.identity.tools === "omfp")
      .map((profile) => ({
        id: profile.offer,
        label: text.newChat(header.profileName(profile.identity)),
        meta: header.profileScope(profile.identity),
        target: { kind: "new", profile } as const,
      })),
  ];
  const selected = destinations.find((d) => d.id === pick);
  const review = async () => {
    if (!selected || checking) return;
    const { target } = selected;
    if (target.kind === "new" && target.profile !== "pi") {
      setChecking(true);
      setError(undefined);
      const { offer } = target.profile;
      try {
        const fresh = decodeHarnesses(await call("harnesses.list", { workspaceId }));
        if (!active.current) return;
        if (!fresh?.profiles.some((p) => p.offer === offer && p.identity.tools === "omfp")) {
          choose(undefined);
          setError(text.changedDraft);
          catalog.refresh();
          return;
        }
      } catch {
        if (active.current) setError(header.profileError);
        return;
      } finally {
        if (active.current) setChecking(false);
      }
    }
    const outcome = preparePaletteRequest(host, workspaceId, target, request);
    if (outcome === "copied") close();
    else setError(outcome === "occupied" ? text.occupiedDraft : text.changedDraft);
  };
  return (
    <section>
      <strong>{text.ask}</strong>
      <p>{text.instructions}</p>
      {thread?.harness?.tools === "native" && <p>{text.native}</p>}
      {native && !profiles && <p role="status">{catalog.refreshing ? handoff.loading : header.profileError}</p>}
      {native && profiles && !destinations.length && <p>{text.noTools}</p>}
      <TextArea
        rows={2}
        label={text.request}
        placeholder={text.example}
        value={request}
        isReadOnly={checking}
        maxLength={2000}
        onChange={(value) => {
          type(value);
          setError(undefined);
        }}
      />
      <Select
        data-testid="palette-destination"
        label={text.destination}
        placeholder={header.chooseAccount}
        wrapOptions
        selectedKey={selected?.id ?? null}
        isDisabled={checking || !destinations.length}
        items={destinations}
        onSelectionChange={(key) => {
          choose(key === null ? undefined : String(key));
          setError(undefined);
        }}
      />
      <Button size="sm" isDisabled={checking || !selected || !request.trim()} onPress={() => void review()}>
        {text.review}
      </Button>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
