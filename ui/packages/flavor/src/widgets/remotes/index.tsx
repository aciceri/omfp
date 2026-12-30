/**
 * The threads footer (UI-1727). Only links, not local thread controls. A new page gets the peer's
 * login, widgets and theme; the user's browser authenticates independently of the index subscription.
 */
import { callUser, useConnection, useHost } from "omfp/sdk";
import { type ReactNode, useEffect, useState } from "react";
import type { RemoteIndex } from "./types.ts";

function Machine({ row, fresh }: { row: RemoteIndex; fresh: boolean }) {
  const online = fresh && row.online;
  const link = (kind: "workspace" | "thread", id: string, title: string, mark: string) => {
    const href = online ? `${row.origin}/#${kind}=${encodeURIComponent(id)}` : undefined;
    return (
      <div
        key={id}
        style={{
          display: "flex",
          gap: "var(--omfp-s2)",
          paddingInlineStart: kind === "thread" ? "1.5em" : "0.5em",
          alignItems: "center",
        }}
      >
        <span aria-hidden="true" style={{ color: "var(--omfp-on-surface-variant)" }}>
          {online ? mark : "·"}
        </span>
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          aria-disabled={!online}
          title={`${row.name} · ${title}`}
          style={{
            color: kind === "workspace" && online ? "var(--omfp-primary)" : "inherit",
            display: "block",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
            lineHeight: 2,
          }}
        >
          {title}
        </a>
      </div>
    );
  };
  return (
    <details
      open
      style={{
        padding: "var(--omfp-s2)",
        borderBlockStart: "1px solid var(--omfp-outline-variant)",
        color: online ? "inherit" : "var(--omfp-on-surface-variant)",
      }}
    >
      <summary title={row.origin} style={{ cursor: "pointer", overflowWrap: "anywhere", lineHeight: 2 }}>
        ↗ {row.name}
        {!online && " · offline"}
      </summary>
      {row.workspaces.map((workspace) => (
        <div key={workspace.id}>
          {link("workspace", workspace.id, workspace.name, "↗")}
          {row.threads
            .filter((t) => t.workspaceId === workspace.id)
            .map((t) => link("thread", t.id, t.title || "Untitled", t.needsAttention ? "!" : t.settled ? "·" : "●"))}
        </div>
      ))}
    </details>
  );
}

export default function Remotes(): ReactNode {
  const host = useHost();
  const connection = useConnection();
  const [rows, setRows] = useState<RemoteIndex[]>([]);
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    setFresh(false);
    if (connection.kind !== "connected") return;
    let active = true;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const result = await callUser<RemoteIndex[]>(host, "remotes.list");
        if (active) {
          setRows(result);
          setFresh(true);
        }
      } catch {
        if (active) setFresh(false);
      } finally {
        pending = false;
      }
    };
    void refresh();
    const stop = host.filePoll(refresh);
    return () => {
      active = false;
      stop();
    };
  }, [host, connection]);
  return rows.map((row) => <Machine key={row.name} row={row} fresh={fresh && connection.kind === "connected"} />);
}
