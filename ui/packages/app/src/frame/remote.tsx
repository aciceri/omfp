/**
 * Imported workspaces (UI-1726, UI-1727). The outer window knows only sidebar labels and ids.
 * The peer owns its whole document, including authentication, widgets, files and theme.
 */
import { Button } from "@omfp/kit";
import type { RemoteWorkspaceIndex } from "@omfp/protocol";
import { useEffect, useState } from "react";
import { callUser, useConnection, useHost, useSettings, useWindowState } from "../sdk/index.ts";
import { REMOTE_TARGET } from "../sdk/keys.ts";
import { LEFT_OPEN } from "./responsive.ts";
import { ShowThreadsButton } from "./responsive.tsx";

export type ImportRow = RemoteWorkspaceIndex & { method: string };

/** Never mount another sidebar inside a peer, including in a reciprocal setup. */
export function embeddedWorkspace(): boolean {
  return window.parent !== window && new URLSearchParams(location.search).get("embedded") === "1";
}

export function useRemoteWorkspaces(enabled: boolean) {
  const host = useHost();
  const methods = useSettings().remoteIndexes;
  const connected = useConnection().kind === "connected";
  const [rows, setRows] = useState<Record<string, ImportRow>>({});
  const [target, setTarget] = useWindowState(REMOTE_TARGET);
  useEffect(() => {
    if (!enabled || !connected || !methods?.length) return;
    setRows((previous) =>
      Object.fromEntries(
        Object.entries(previous)
          .filter(([method]) => methods.includes(method))
          .map(([method, row]) => [method, { ...row, online: false }]),
      ),
    );
    let active = true;
    const pending = new Set<string>();
    const read = async (method: string) => {
      if (pending.has(method) || !method.startsWith("remote.index.")) return;
      pending.add(method);
      try {
        const row = await callUser<RemoteWorkspaceIndex>(host, method);
        const url = new URL(row.origin);
        if (url.origin !== row.origin || !["https:", "http:"].includes(url.protocol) || url.origin === location.origin)
          throw new Error("Expected a distinct HTTP(S) origin");
        if (active) setRows((previous) => ({ ...previous, [method]: { ...row, method } }));
      } catch {
        if (active)
          setRows((previous) => {
            const row = previous[method];
            return row ? { ...previous, [method]: { ...row, online: false } } : previous;
          });
      } finally {
        pending.delete(method);
      }
    };
    const refresh = () => {
      for (const method of methods) void read(method);
    };
    refresh();
    const stop = host.filePoll(refresh);
    return () => {
      active = false;
      stop();
    };
  }, [host, enabled, connected, methods]);
  const imports = enabled
    ? (methods ?? []).flatMap((method) => {
        const row = rows[method];
        return row ? [connected ? row : { ...row, online: false }] : [];
      })
    : [];
  const current = imports.find((row) => row.method === target?.method && row.workspaceId === target.workspaceId);
  useEffect(() => {
    if (target && !current) setTarget(undefined);
  }, [target, current, setTarget]);
  return { imports, current };
}

export function RemotePanel({ row, collapsed, phone }: { row: ImportRow; collapsed: boolean; phone: boolean }) {
  const [target, setTarget] = useWindowState(REMOTE_TARGET);
  const [, setOpen] = useWindowState(LEFT_OPEN);
  if (!target) return null;
  const destination =
    target.threadId === undefined
      ? `workspace=${encodeURIComponent(target.workspaceId)}`
      : `thread=${encodeURIComponent(target.threadId)}`;
  const src = `${row.origin}/?embedded=1#${destination}`;
  return (
    <>
      <div className="omfp-remote-bar">
        {collapsed && <ShowThreadsButton />}
        {phone && <Button onPress={() => setOpen(true)}>Threads</Button>}
        <span>
          {row.name} ↗ {row.machine}
          {!row.online && " · offline"}
        </span>
        <Button onPress={() => setTarget(undefined)}>Back to local</Button>
      </div>
      <iframe
        key={target.launch}
        data-testid="remote-workspace"
        title={`${row.name} on ${row.machine}`}
        src={src}
        inert={!row.online}
        referrerPolicy="no-referrer"
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
      />
    </>
  );
}
