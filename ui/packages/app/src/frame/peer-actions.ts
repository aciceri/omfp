/** Imported sidebar actions (UI-1729). Borrow the open panel, or connect just for the action
 * without navigating the window. An old sidebar snapshot is never authority for a delete. */
import type { CloseJobs, RemoteWorkspaceIndex } from "@omfp/protocol";
import { closeThread, reportError } from "../sdk/actions.ts";
import { conversationActions } from "../sdk/conversation.ts";
import type { OmfpHost } from "../sdk/host.tsx";
import { indexLive } from "../sdk/launch-cache.ts";
import { WindowStore } from "../sdk/window-store.ts";
import { strings } from "../strings/index.ts";
import type { ImportRow, OpenPeer } from "./remote.tsx";

export type PeerAction = "archive" | "unarchive" | "delete" | "copy" | "export";
export type PeerThread = RemoteWorkspaceIndex["threads"][number];

export class PeerSessions {
  readonly #states = new Map<string, WindowStore>();
  publish?: ((method: string, peer: OmfpHost, changed?: ReadonlySet<string>) => void) | undefined;
  visible?: { method: string; host: OmfpHost } | undefined;

  state(method: string) {
    let state = this.#states.get(method);
    if (!state) {
      state = new WindowStore();
      this.#states.set(method, state);
    }
    return state;
  }

  async run(
    local: OmfpHost,
    open: OpenPeer,
    row: ImportRow,
    thread: PeerThread,
    action: PeerAction,
    current: () => boolean,
    jobs?: CloseJobs,
  ): Promise<void> {
    if (!current()) return reportError(local, "Imported workspace is no longer available");
    const { method, workspaceId } = row;
    const threadId = thread.id;
    let temporary: ReturnType<OpenPeer> | undefined;
    try {
      let peer: OmfpHost;
      if (this.visible?.method === method) {
        peer = this.visible.host;
      } else {
        temporary = open(method, this.state(method));
        peer = temporary.host;
      }
      const validate = () => {
        // The client may have disconnected or restored a thread since the last animation frame.
        const snapshot = peer.client.model;
        const found = snapshot.index.threads.get(threadId);
        if (
          !current() ||
          snapshot.connection.kind !== "connected" ||
          snapshot.topic("index")?.sync.kind !== "live" ||
          !found ||
          found.workspaceId !== workspaceId ||
          (found.archivedAt ?? null) !== (thread.archivedAt ?? null)
        )
          throw new Error("Imported thread is no longer available");
        return found;
      };
      if (action === "copy" || action === "export") {
        const ready = temporary
          ? firstIndex(peer).then(() => {
              validate();
            })
          : undefined;
        if (!ready) validate();
        await conversationActions(peer, local, ready)[action](threadId);
        return;
      }
      if (temporary) await firstIndex(peer);
      const found = validate();
      const before = peer.client.model.index.threads;
      if (action === "unarchive") {
        await peer.client.call("threads.unarchive", { threadId });
      } else {
        if ((action === "delete") !== (found.archivedAt != null)) return;
        await closeThread(peer, action === "archive" ? "threads.archive" : "threads.delete", threadId, jobs, {
          host: local,
          remote: {
            title: found.title || strings.shell.untitled,
            retry: (choice) => void this.run(local, open, row, thread, action, current, choice),
          },
        });
      }
      // Background sessions close before the next animation frame. Read their confirmed index now.
      if (temporary && current()) {
        // A parent action can also archive or delete finished descendants (AGT-424).
        // Merge only confirmed transitions, never the temporary session's entire snapshot.
        const after = peer.client.model.index.threads;
        const changed = new Set<string>();
        for (const [id, previous] of before) {
          if (previous.workspaceId !== workspaceId) continue;
          const next = after.get(id);
          if (!next || (previous.archivedAt ?? null) !== (next.archivedAt ?? null)) changed.add(id);
        }
        if (changed.size) this.publish?.(method, peer, changed);
      }
    } catch (error) {
      reportError(local, error);
    } finally {
      temporary?.close();
    }
  }
}

/** Only the first connection attempt. In particular do not replay clicks after a reconnect. */
async function firstIndex(peer: OmfpHost) {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const check = () => {
    const snapshot = peer.frames.getSnapshot();
    const kind = snapshot.connection.kind;
    if (kind === "connected" && indexLive(snapshot)) resolve();
    else if (kind !== "connecting" && kind !== "connected") reject(new Error("Peer unavailable"));
  };
  const unsubscribe = peer.frames.subscribe(check);
  const timeout = setTimeout(() => reject(new Error("Peer did not respond")), 10000);
  try {
    check();
    await promise;
  } finally {
    clearTimeout(timeout);
    unsubscribe();
  }
}
