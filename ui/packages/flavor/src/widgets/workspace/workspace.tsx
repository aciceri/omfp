/**
 * `omfp:workspace` (UI-025): the current workspace — the selected thread's, else the draft thread's (UI-023). Header:
 * name (renamed in place), folder path (copyable), a warning when several threads work in it (DMN-027). Then its
 * top-level folders (DMN-022): name, and the target of a symlink. The daemon rescans on its own (DMN-023); `:rescan`
 * forces it.
 */

import type { Workspace } from "@omfp/protocol";
import { Badge, BorderBox, Button, EmptyState, Icon, IconButton, TextField } from "omfp/kit";
import {
  reportError,
  strings,
  useCall,
  useCurrentWorkspaceId,
  useHost,
  useReportSuccess,
  useThreads,
  useWorkspace,
  type WidgetProps,
  type WorkspaceRow,
  workspaceRow,
} from "omfp/sdk";
import { type FormEvent, type ReactNode, useMemo, useState } from "react";

const text = strings.shell.workspace;

/** Runs a call, reporting its failure to the frame; resolves to whether it succeeded. */
function useAttempt(): (call: () => Promise<unknown>) => Promise<boolean> {
  const host = useHost();
  return async (call) => {
    try {
      await call();
      return true;
    } catch (error) {
      reportError(host, error);
      return false;
    }
  };
}

export function WorkspaceWidget(_props: WidgetProps): ReactNode {
  const shown = useCurrentWorkspaceId();
  return (
    <section
      className="omfp-workspace"
      data-testid="workspaces-panel"
      data-omfp-scope="workspace"
      aria-label={text.label}
    >
      {shown === undefined ? (
        <EmptyState icon="folder-open" title={text.none} data-testid="no-workspace" />
      ) : (
        <CurrentWorkspace key={shown} workspaceId={shown} />
      )}
    </section>
  );
}

function CurrentWorkspace({ workspaceId }: { workspaceId: string }): ReactNode {
  const { workspace } = useWorkspace(workspaceId);
  const summaries = useThreads();
  const threads = useMemo(() => [...summaries.values()], [summaries]);
  if (workspace === undefined) {
    return null;
  }
  const row = workspaceRow(workspace, threads);
  return (
    <article className="omfp-workspace__current" data-testid="workspace-current" data-workspace-id={workspaceId}>
      <Header workspace={workspace} row={row} />
      <Folders row={row} />
    </article>
  );
}

function Header({ workspace, row }: { workspace: Workspace; row: WorkspaceRow }): ReactNode {
  const attempt = useAttempt();
  const reportSuccess = useReportSuccess();
  const copy = () =>
    void attempt(() => navigator.clipboard.writeText(row.path)).then((ok) => ok && reportSuccess(text.copied));
  return (
    <header className="omfp-workspace__header">
      <WorkspaceName workspace={workspace} />
      <div className="omfp-workspace__folder">
        <Icon name="folder-open" className="omfp-workspace__folder-icon" />
        <code className="omfp-workspace__path" data-testid="workspace-path" title={text.path}>
          {row.path}
        </code>
        <IconButton
          label={text.copyPath}
          icon={<Icon name="copy" />}
          data-testid="copy-workspace-path"
          onPress={copy}
        />
      </div>
      {row.shared && (
        <div className="omfp-workspace__meta">
          <Badge tone="warning" data-testid="shared-warning" title={text.sharedHint}>
            {text.shared(row.threadCount)}
          </Badge>
        </div>
      )}
    </header>
  );
}

function WorkspaceName({ workspace }: { workspace: Workspace }): ReactNode {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(workspace.name);
  const call = useCall();
  const attempt = useAttempt();
  if (!editing) {
    return (
      <div className="omfp-workspace__title">
        <h2 data-testid="workspace-name">{workspace.name}</h2>
        <Button
          size="sm"
          variant="quiet"
          data-testid="rename-workspace"
          onPress={() => {
            setName(workspace.name);
            setEditing(true);
          }}
        >
          {text.rename}
        </Button>
      </div>
    );
  }
  const save = (event: FormEvent) => {
    event.preventDefault();
    setEditing(false);
    const trimmed = name.trim();
    if (trimmed !== "" && trimmed !== workspace.name) {
      void attempt(() => call("workspaces.update", { workspaceId: workspace.id, name: trimmed }));
    }
  };
  return (
    <form className="omfp-workspace__title" data-testid="workspace-name-form" onSubmit={save}>
      <TextField
        label={text.nameLabel}
        hideLabel
        value={name}
        onChange={setName}
        // The editor opens on request and takes the focus (UI-092)
        autoFocus
        inputProps={{
          "data-testid": "workspace-name-input",
          onKeyDown: (event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              setEditing(false);
            }
          },
        }}
      />
      <Button type="submit" size="sm" variant="primary" data-testid="workspace-name-save">
        {text.save}
      </Button>
    </form>
  );
}

/** The top-level folders (DMN-022): a link's icon and target say it is a symlink. */
function Folders({ row }: { row: WorkspaceRow }): ReactNode {
  return (
    <BorderBox aria-labelledby="omfp-workspace-folders" title={text.folders} level={3} titleId="omfp-workspace-folders">
      {row.folders.length === 0 ? (
        <EmptyState icon="folder" title={text.noFolder} />
      ) : (
        <ul>
          {row.folders.map((folder) => (
            <li
              key={folder.name}
              className="omfp-workspace__entry"
              data-testid="workspace-folder"
              data-name={folder.name}
              data-link={folder.target === undefined ? undefined : "true"}
            >
              <Icon name={folder.target === undefined ? "folder" : "link-2"} className="omfp-workspace__entry-icon" />
              <strong className="omfp-workspace__entry-name">{folder.name}</strong>
              {folder.target !== undefined && (
                <span className="omfp-workspace__target" data-testid="folder-target" title={text.linkHint}>
                  {text.linkTarget(folder.target)}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </BorderBox>
  );
}
