/** Imported workspaces are ordinary sidebar sections, without local move/delete actions (UI-1727). */
import { ActionRow, RowList, ThreadRow, WorkspaceSection } from "@omfp/kit";
import type { ImportRow } from "../../frame/remote.tsx";
import { LEFT_OPEN } from "../../frame/responsive.ts";
import { useWindowState } from "../../sdk/index.ts";
import { REMOTE_TARGET } from "../../sdk/keys.ts";
import { strings } from "../../strings/index.ts";
import { toggled } from "../../vm/threads.ts";
import { relativeAge } from "./age.ts";
import { COLLAPSED_WORKSPACES } from "./keys.ts";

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

export function RemoteSection({ row, filtering }: { row: ImportRow; filtering: boolean }) {
  const [target, setTarget] = useWindowState(REMOTE_TARGET);
  const [, setOpen] = useWindowState(LEFT_OPEN);
  const [collapsed, setCollapsed] = useWindowState(COLLAPSED_WORKSPACES);
  const { name, machine, method, workspaceId, threads } = row;
  const current = target?.method === method;
  const expanded = filtering || !collapsed.includes(method);
  const text = strings.shell.threads;
  const label = `${name} ↗ ${machine}`;
  const open = (threadId?: string) => {
    if (!row.online || workspaceId === undefined) return;
    // The peer may have changed conversations inside the frame (notably after sending a draft).
    setTarget({
      method,
      workspaceId,
      launch: (target?.launch ?? 0) + 1,
      ...(threadId === undefined ? {} : { threadId }),
    });
    setOpen(false);
  };
  return (
    <WorkspaceSection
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
      count={threads.length}
      expanded={expanded}
      current={current}
      currentLabel={text.current}
      toggleLabel={expanded ? text.collapse(label) : text.expand(label)}
      onExpandedChange={() => setCollapsed((ids) => toggled(ids, method))}
    >
      <RowList>
        {threads.map((thread) => (
          <ThreadRow
            key={thread.id}
            title={thread.title || strings.shell.untitled}
            placeholder={!thread.title}
            selected={current && target.threadId === thread.id}
            state={!row.online ? "idle" : thread.needsAttention ? "awaiting" : thread.settled ? "idle" : "running"}
            meta={relativeAge(thread.updatedAt, Date.now())}
            onSelect={() => open(thread.id)}
            selectProps={{ disabled: !row.online }}
          />
        ))}
      </RowList>
      <ActionRow isDisabled={!row.online} onPress={() => open()}>
        {text.addThread}
      </ActionRow>
    </WorkspaceSection>
  );
}
