/** Imported rows have their own action target; never expose a peer id as a local thread (UI-1729). */
import { ActionRow, Button, RowList, ThreadRow, ToggleRow, WorkspaceSection } from "@omfp/kit";
import type { ImportRow } from "../../frame/remote.tsx";
import { LEFT_OPEN } from "../../frame/responsive.ts";
import { useWindowState } from "../../sdk/index.ts";
import { REMOTE_TARGET } from "../../sdk/keys.ts";
import { strings } from "../../strings/index.ts";
import { toggled } from "../../vm/threads.ts";
import { relativeAge } from "./age.ts";
import { ARCHIVED_OPEN, COLLAPSED_WORKSPACES } from "./keys.ts";
import type { DragStart, DragState } from "./reorder.ts";
import { closeOnMiddleClick } from "./summary-row.tsx";

const reasons = {
  unauthorized: "token rejected",
  version_mismatch: "incompatible protocol version",
  workspace_not_found: "workspace not found",
};

export function matchingImports(imports: readonly ImportRow[], query: string): readonly ImportRow[] {
  const match = query.trim().toLowerCase();
  if (!match) return imports;
  return imports.flatMap((row) => {
    if (`${row.name} ↗ ${row.machine}`.toLowerCase().includes(match)) return [row];
    const threads = row.threads.filter((thread) => thread.title.toLowerCase().includes(match));
    return threads.length ? [{ ...row, threads }] : [];
  });
}

export function RemoteSection({
  row,
  filtering,
  drag,
  start,
  last,
}: {
  row: ImportRow;
  filtering: boolean;
  drag: DragState | undefined;
  start: DragStart;
  last: boolean;
}) {
  const [target, setTarget] = useWindowState(REMOTE_TARGET);
  const [, setOpen] = useWindowState(LEFT_OPEN);
  const [collapsed, setCollapsed] = useWindowState(COLLAPSED_WORKSPACES);
  const { name, machine, method, workspaceId, threads } = row;
  const [archives, setArchives] = useWindowState(ARCHIVED_OPEN);
  const active = threads.filter((t) => t.archivedAt == null);
  const archived = threads
    .filter((t) => t.archivedAt != null)
    .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0));
  const shown = filtering || archives.includes(method);
  const current = target?.method === method;
  const expanded = filtering || !collapsed.includes(method);
  const text = strings.shell.threads;
  const label = `${name} ↗ ${machine}`;
  const open = (threadId?: string) => {
    if (!row.online || workspaceId === undefined) return;
    setTarget({
      method,
      workspaceId,
      ...(threadId === undefined ? {} : { threadId }),
    });
    setOpen(false);
  };
  const render = (thread: (typeof threads)[number]) => {
    const archived = thread.archivedAt != null;
    const title = thread.title || strings.shell.untitled;
    const close = () => row.run?.(thread, archived ? "delete" : "archive");
    const middle = closeOnMiddleClick(close);
    return (
      <ThreadRow
        key={thread.id}
        title={title}
        placeholder={!thread.title}
        archived={archived}
        selected={current && target.threadId === thread.id}
        state={!row.online ? "idle" : thread.needsAttention ? "awaiting" : thread.settled ? "idle" : "running"}
        meta={relativeAge(thread.updatedAt, Date.now())}
        onSelect={() => open(thread.id)}
        selectProps={{
          disabled: !row.online,
          "data-remote-method": method,
          "data-remote-thread": thread.id,
          onMouseDown: middle,
          onAuxClick: middle,
        }}
        {...(row.run && {
          onDelete: close,
          deleteLabel: archived ? text.deleteThread(title) : text.archiveThread(title),
          deleteProps: { "data-testid": archived ? "remote-delete" : "remote-archive" },
          actions: archived && (
            <Button
              size="sm"
              variant="quiet"
              aria-label={text.unarchiveThread(title)}
              data-testid="remote-restore"
              onPress={() => row.run?.(thread, "unarchive")}
            >
              {text.unarchive}
            </Button>
          ),
        })}
      />
    );
  };
  return (
    <WorkspaceSection
      data-testid="workspace-section"
      data-workspace-id={method}
      data-imported="true"
      headProps={{ onPointerDown: start({ kind: "workspace", id: method }) }}
      toggleProps={{ "data-testid": "workspace-collapse", "data-reorder-handle": true }}
      nameProps={{ "data-testid": "workspace-section-name" }}
      data-dragging={drag?.source.kind === "workspace" && drag.source.id === method ? "true" : undefined}
      data-drop={
        drag?.target?.kind !== "workspace"
          ? undefined
          : drag.target.beforeId === method
            ? "before"
            : last && drag.target.beforeId === undefined
              ? "after"
              : undefined
      }
      data-remote-offline={!row.online || undefined}
      name={
        <>
          {name}{" "}
          <small>
            ↗ {machine}
            {!row.online && ` · ${row.reason ? reasons[row.reason] : "offline"}`}
          </small>
        </>
      }
      path={row.origin}
      count={active.length}
      expanded={expanded}
      current={current}
      currentLabel={text.current}
      toggleLabel={expanded ? text.collapse(label) : text.expand(label)}
      onExpandedChange={() => setCollapsed((ids) => toggled(ids, method))}
    >
      <RowList>{active.map(render)}</RowList>
      <ActionRow isDisabled={!row.online} onPress={() => open()}>
        {text.addThread}
      </ActionRow>
      {archived.length > 0 && (
        <>
          <ToggleRow
            expanded={shown}
            data-testid="remote-archived-toggle"
            onPress={() => setArchives((ids) => toggled(ids, method))}
          >
            {text.archived(archived.length)}
          </ToggleRow>
          {shown && <RowList>{archived.map(render)}</RowList>}
        </>
      )}
    </WorkspaceSection>
  );
}
