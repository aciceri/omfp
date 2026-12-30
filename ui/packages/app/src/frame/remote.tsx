/**
 * Imported workspaces (UI-1726, UI-1727). The outer window knows only sidebar labels and ids.
 * The peer owns its whole document, including authentication, widgets, files and theme.
 */
import { Button } from "@omfp/kit";
import type { RemoteWorkspaceIndex } from "@omfp/protocol";
import { useEffect, useRef, useState } from "react";
import { callUser, useConnection, useHost, useSettings, useWindowState } from "../sdk/index.ts";
import { REMOTE_TARGET } from "../sdk/keys.ts";
import { LEFT_OPEN } from "./responsive.ts";
import { ShowThreadsButton } from "./responsive.tsx";

export type ImportRow = RemoteWorkspaceIndex & { method: string };

/** Never mount another sidebar inside a peer, including in a reciprocal setup. */
export function embeddedWorkspace(): boolean {
  return window.parent !== window && new URLSearchParams(location.search).get("embedded") === "1";
}

function snapshot(method: string, row: RemoteWorkspaceIndex, previous?: ImportRow): ImportRow | undefined {
  // A method identifies one origin and workspace. Never navigate an open panel elsewhere.
  if (previous && (previous.origin !== row.origin || previous.name !== row.name)) {
    const { name, machine, origin } = previous;
    return { name, machine, origin, method, online: false, threads: [] };
  }
  const url = new URL(row.origin);
  const loopback = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(url.hostname);
  if (
    url.origin !== row.origin ||
    url.origin === location.origin ||
    !(url.protocol === "https:" || (url.protocol === "http:" && loopback))
  )
    return undefined;
  // A reloaded declaration starts with an empty index. Keep the frame inert while it reconnects,
  // but not after the peer confirms that the workspace is gone or access was refused.
  if (previous && !row.online && !row.workspaceId && !row.reason)
    return { ...previous, machine: row.machine, online: false };
  return { ...row, method };
}

export function useRemoteWorkspaces(enabled: boolean) {
  const host = useHost();
  const methods = useSettings().remoteIndexes;
  // Settings snapshots recreate arrays. Restart only when the actual set of imports changes.
  const key = enabled ? (methods?.join(" ") ?? "") : "";
  // A new hello confirms only the local connection. Each peer must answer on it before
  // its cached row can become interactive, even if React batched the disconnect and hello.
  const connection = useConnection();
  type Cache = Record<string, { connection: typeof connection; row: ImportRow }>;
  const [rows, setRows] = useState<Cache>({});
  const latest = useRef(rows);
  const [target, setTarget] = useWindowState(REMOTE_TARGET);
  useEffect(() => {
    const names = key ? key.split(" ") : [];
    const publish = (next: Cache) => {
      latest.current = next;
      setRows(next);
    };
    const kept = Object.entries(latest.current).filter(([method]) => names.includes(method));
    if (kept.length !== Object.keys(latest.current).length) publish(Object.fromEntries(kept));
    if (connection.kind !== "connected" || !names.length) return;
    let active = true;
    const pending = new Set<string>();
    const read = async (method: string) => {
      if (pending.has(method) || !method.startsWith("remote.index.")) return;
      pending.add(method);
      const cached = latest.current[method];
      const previous = cached?.row;
      let next: ImportRow | undefined;
      try {
        const row = await callUser<RemoteWorkspaceIndex>(host, method);
        next = snapshot(method, row, previous);
      } catch {
        if (previous?.online) next = { ...previous, online: false };
      } finally {
        pending.delete(method);
      }
      if (active && next && (cached?.connection !== connection || JSON.stringify(next) !== JSON.stringify(previous)))
        publish({ ...latest.current, [method]: { connection, row: next } });
    };
    const refresh = () => {
      for (const method of names) void read(method);
    };
    refresh();
    const stop = host.filePoll(refresh);
    return () => {
      active = false;
      stop();
    };
  }, [host, connection, key]);
  const imports = enabled
    ? (methods ?? []).flatMap((method) => {
        const cached = rows[method];
        if (!cached) return [];
        return [cached.connection === connection ? cached.row : { ...cached.row, online: false }];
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
        allow="microphone 'src'; clipboard-write 'src'"
        data-omfp-remote={row.name}
        inert={!row.online}
        referrerPolicy="no-referrer"
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
      />
    </>
  );
}
