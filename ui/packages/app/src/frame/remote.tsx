/**
 * Imported workspaces (UI-1726..1728). Keep sidebar projections on the local host.
 * The native view and its widgets run against the selected peer's own client and window state.
 * The panel adds no bar of its own (UI-1735): the sidebar leads back to the local threads.
 */
import { type RemoteWorkspaceIndex, remoteThreads } from "@omfp/protocol";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  callUser,
  FOCUS_COMPOSER,
  type OmfpHost,
  OmfpProvider,
  SELECTED_THREAD,
  threadActions,
  useAnnounce,
  useConnection,
  useHost,
  useSettings,
  useSnapshot,
  useWindowState,
} from "../sdk/index.ts";
import { REMOTE_TARGET } from "../sdk/keys.ts";
import { indexLive } from "../sdk/launch-cache.ts";
import type { WindowStore } from "../sdk/window-store.ts";
import { strings } from "../strings/index.ts";
import { type NotificationPort, noticeTag } from "./notifications.ts";
import { type PeerAction, PeerSessions, type PeerThread } from "./peer-actions.ts";

export type ImportRow = RemoteWorkspaceIndex & {
  method: string;
  run?: (thread: PeerThread, action: PeerAction) => void;
  /** Gives the focus to the composer of one of its threads once shown (UI-991). */
  focusComposer?: (threadId: string) => void;
};

export type OpenPeer = (method: string, state: WindowStore) => { host: OmfpHost; close(): void };

function snapshot(
  method: string,
  row: RemoteWorkspaceIndex,
  previous?: ImportRow,
  live = false,
): ImportRow | undefined {
  // A method identifies one origin and workspace. Never navigate an open panel elsewhere.
  if (previous && (previous.origin !== row.origin || previous.name !== row.name)) {
    const { name, machine, origin } = previous;
    return { name, machine, origin, method, online: false, threads: [] };
  }
  const url = new URL(row.origin);
  const loopback = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(url.hostname);
  if (url.origin !== row.origin || !(url.protocol === "https:" || (url.protocol === "http:" && loopback)))
    return undefined;
  // A reloaded declaration starts with an empty index. Retain the last sidebar list while it reconnects,
  // but not after the peer confirms that the workspace is gone or access was refused.
  if (
    previous &&
    !row.online &&
    (!row.workspaceId || (live && previous.workspaceId === row.workspaceId)) &&
    !row.reason
  )
    return { ...previous, machine: row.machine, online: false };
  return { ...row, method };
}

export function useRemoteWorkspaces(enabled: boolean, openPeer?: OpenPeer) {
  const [sessions] = useState(() => new PeerSessions());
  const host = useHost();
  const methods = useSettings().remoteIndexes;
  // Settings snapshots recreate arrays. Restart only when the actual set of imports changes.
  const key = enabled ? (methods?.join(" ") ?? "") : "";
  // A new hello confirms only the local connection. Each peer must answer on it before
  // its cached row can become interactive, even if React batched the disconnect and hello.
  const connection = useConnection();
  type Cache = Record<string, { connection: typeof connection; row: ImportRow; live?: boolean }>;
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
    // A live update supersedes an older in-flight poll. Background sessions only own their
    // action's changes: another simultaneous session may already have changed a different thread.
    sessions.publish = (method, peer, changed) => {
      const cached = latest.current[method];
      const row = cached?.row;
      const model = peer.client.model;
      if (
        cached?.connection !== connection ||
        !row?.online ||
        !row.workspaceId ||
        model.connection.kind !== "connected" ||
        model.topic("index")?.sync.kind !== "live" ||
        !model.index.workspaces.has(row.workspaceId)
      )
        return;
      let threads: RemoteWorkspaceIndex["threads"];
      if (changed === undefined) {
        threads = remoteThreads(model.index.threads.values(), row.workspaceId);
      } else {
        const workspaceId = row.workspaceId;
        threads = row.threads.flatMap((t) => {
          if (!changed.has(t.id)) return [t];
          const found = model.index.threads.get(t.id);
          return found ? remoteThreads([found], workspaceId) : [];
        });
      }
      if (JSON.stringify(row.threads) === JSON.stringify(threads)) return;
      publish({ ...latest.current, [method]: { connection, row: { ...row, threads }, live: true } });
    };
    const pending = new Set<string>();
    const read = async (method: string) => {
      if (pending.has(method) || !method.startsWith("remote.index.")) return;
      pending.add(method);
      const cached = latest.current[method];
      const previous = cached?.row;
      let next: ImportRow | undefined;
      try {
        const row = await callUser<RemoteWorkspaceIndex>(host, method);
        const last = latest.current[method];
        next = snapshot(method, row, last?.row, last?.live);
      } catch {
        const last = latest.current[method]?.row;
        if (last?.online) next = { ...last, online: false };
      } finally {
        pending.delete(method);
      }
      if (
        active &&
        next &&
        (latest.current[method] === cached || !next.online) &&
        (cached?.connection !== connection ||
          (next.online && cached?.live) ||
          JSON.stringify(next) !== JSON.stringify(previous))
      )
        publish({
          ...latest.current,
          [method]: {
            connection,
            row: next,
            live: !next.online && !next.reason && latest.current[method]?.live === true,
          },
        });
    };
    const refresh = () => {
      for (const method of names) void read(method);
    };
    refresh();
    const stop = host.filePoll(refresh);
    return () => {
      active = false;
      sessions.publish = undefined;
      stop();
    };
  }, [host, connection, key, sessions]);
  const imports = enabled
    ? (methods ?? []).flatMap((method) => {
        const cached = rows[method];
        if (!cached) return [];
        const row = cached.row;
        if (cached.connection !== connection || connection.kind !== "connected") return [{ ...row, online: false }];
        if (!openPeer || !row.online) return [row];
        const current = () => {
          const entry = latest.current[method];
          return (
            entry?.connection === connection &&
            entry.row.online &&
            entry.row.workspaceId === row.workspaceId &&
            host.client.model.connection === connection
          );
        };
        return [
          {
            ...row,
            focusComposer: (threadId: string) => sessions.state(method).set(FOCUS_COMPOSER, threadId),
            run: (thread: PeerThread, action: PeerAction) =>
              void sessions.run(host, openPeer, row, thread, action, current),
          },
        ];
      })
    : [];
  const current = imports.find((row) => row.method === target?.method && row.workspaceId === target.workspaceId);
  useEffect(() => {
    if (target && !current) setTarget(undefined);
  }, [target, current, setTarget]);
  return { imports, current, sessions };
}

/** Only the local port handles worker pushes. A peer click reopens its import even after switching away.
 * Never give the worker a bare peer thread ID or a URL it would resolve against the local daemon. */
export function peerNotifications(
  port: NotificationPort,
  row: ImportRow,
  local: OmfpHost,
  focus: () => void,
): NotificationPort {
  const { method, workspaceId, machine } = row;
  return {
    permission: () => port.permission(),
    requestPermission: () => port.requestPermission(),
    show(notice) {
      const { threadId, url: _url, ...rest } = notice;
      port.show({ ...rest, title: `${notice.title} ↗ ${machine}`, tag: `${method}:${noticeTag(notice)}` }, () => {
        focus();
        if (workspaceId && threadId) local.window.set(REMOTE_TARGET, { method, workspaceId, threadId });
      });
    },
  };
}

export function RemotePanel({
  row,
  offlineControls,
  openPeer,
  sessions,
  children,
}: {
  row: ImportRow;
  /** The local way to the threads, outside the peer's view while that is inert (UI-1735). */
  offlineControls: ReactNode;
  openPeer: OpenPeer | undefined;
  sessions: PeerSessions;
  children: (offline: boolean) => ReactNode;
}) {
  const [target, setTarget] = useWindowState(REMOTE_TARGET);
  const [peer, setPeer] = useState<OmfpHost>();
  const connected = useConnection().kind === "connected";
  const announce = useAnnounce();
  const method = row.method;
  useLayoutEffect(() => {
    if (!openPeer) return;
    const session = openPeer(method, sessions.state(method));
    sessions.visible = { method, host: session.host };
    setPeer(session.host);
    let previous = session.host.frames.getSnapshot().index.threads;
    const unsubscribe = session.host.frames.subscribe(() => {
      const { index } = session.host.frames.getSnapshot();
      if (index.threads === previous) return;
      previous = index.threads;
      sessions.publish?.(method, session.host);
    });
    return () => {
      unsubscribe();
      sessions.visible = undefined;
      session.host.init.dispose();
      session.close();
    };
  }, [method, openPeer, sessions]);
  useLayoutEffect(() => {
    if (!peer || !target) return;
    const { workspaceId, threadId } = target;
    const actions = threadActions(peer);
    if (threadId === undefined) actions.openDraft(workspaceId);
    else actions.select(threadId);
    // Keep the sidebar in sync when the peer creates a thread from a draft or navigates itself.
    return peer.window.subscribe(SELECTED_THREAD, () => {
      const id = peer.window.get(SELECTED_THREAD);
      setTarget({ method, workspaceId, ...(id === undefined ? {} : { threadId: id }) });
    });
  }, [peer, target, setTarget, method]);
  return peer ? (
    <OmfpProvider host={peer}>
      <PeerView
        online={connected}
        offlineControls={offlineControls}
        // The peer's own live region is inert by then.
        onLost={() => announce(strings.shell.threads.peerOffline(row.name, row.machine))}
      >
        {children}
      </PeerView>
    </OmfpProvider>
  ) : (
    <>
      <div className="omfp-peer" data-testid="remote-workspace" inert={!row.online} />
      {offlineControls}
    </>
  );
}

function PeerView({
  online,
  offlineControls,
  onLost,
  children,
}: {
  online: boolean;
  offlineControls: ReactNode;
  onLost: () => void;
  children: (offline: boolean) => ReactNode;
}) {
  const live = useSnapshot((s) => s.connection.kind === "connected" && indexLive(s));
  // The sidebar projection may restart on reload while this session remains live.
  const offline = !online || !live;
  const lost = useRef(onLost);
  lost.current = onLost;
  const wasLive = useRef(false);
  useEffect(() => {
    // A lost local connection is announced by the local status.
    if (wasLive.current && !live && online) lost.current();
    wasLive.current = live;
  }, [live, online]);
  return (
    <>
      <div className="omfp-peer" data-testid="remote-workspace" inert={offline}>
        {children(offline)}
      </div>
      {offline && offlineControls}
    </>
  );
}
