/** Temporary, device-local storage for an update (UI-1872, UI-2123). IndexedDB clones a whole window in one
 * transaction. The tab keeps only the lookup key. A single-window phone can keep that key across a relaunch. */

import { iosApp, serverPicker } from "../sdk/ios-app.ts";
import type { Draft, DraftThread } from "../sdk/keys.ts";
import { TOKEN_KEY } from "../vm/token.ts";

export interface DraftSnapshot {
  readonly drafts: readonly (readonly [string, Draft])[];
  readonly thread?: DraftThread;
}

/** A non-secret sign-in generation, never a copy of the user's token. */
export interface StoredDrafts extends DraftSnapshot {
  readonly login: string | null;
}

export interface DraftDevice {
  /** Resolves only after commit. */
  save(snapshot: StoredDrafts): Promise<string>;
  /** Reads and removes the record in one transaction. */
  take(id: string): Promise<unknown>;
  drop(id: string): Promise<void>;
}

type Shelf = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export interface DraftStorage {
  readonly tab: Shelf;
  readonly phone?: Shelf | undefined;
  readonly device: DraftDevice;
  readonly login: string | null;
  readonly current: () => boolean;
}

export const STASH = "omfp.stash";
export const TICKET = "omfp.reloadDraft/1";
const LOGIN = "omfp.reloadLogin";
const DATABASE = "omfp.reloadDrafts";
const STORE = "windows";
const DAY = 24 * 60 * 60 * 1000;

const identifier = () => crypto.getRandomValues(new Uint32Array(4)).join("-");

/** The native app can announce its capabilities after the page starts. Consult them at the actual handoff.
 * A phone's existing ticket can also precede that announcement on a fresh native page. */
export function browserDraftStorage(local: Shelf | undefined, token: string): DraftStorage {
  const generation = () => local?.getItem(LOGIN) ?? null;
  const login = generation();
  return {
    tab: window.sessionStorage,
    get phone() {
      const app = iosApp(window);
      if (app) return app.windows ? undefined : local;
      return serverPicker(window) && local?.getItem(TICKET) ? local : undefined;
    },
    device: draftDevice,
    login,
    current: () => local !== undefined && local.getItem(TOKEN_KEY) === token && generation() === login,
  };
}

/** Rotate the generation too: sessionStorage in other tabs cannot be cleared here. */
export function clearReloadDrafts(local: Shelf | undefined): void {
  try {
    local?.removeItem(TICKET);
    local?.removeItem(LOGIN);
    local?.setItem(LOGIN, identifier());
  } catch {
    // Login itself still works where local storage is full.
  }
  try {
    window.sessionStorage.removeItem(STASH);
    window.sessionStorage.removeItem(TICKET);
    indexedDB.deleteDatabase(DATABASE);
  } catch {
    // Login itself still works where browser storage is disabled.
  }
}

/** Only on demand. A blocked or stalled database must not hang Reload or leave startup blank. */
function transaction<T>(run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    let active: IDBTransaction | undefined;
    let stopped = false;
    const fail = (cause: unknown) => {
      stopped = true;
      clearTimeout(timer);
      reject(cause);
    };
    const stop = (error: unknown) => {
      try {
        active?.abort();
      } catch (cleanup) {
        return fail(new AggregateError([error, cleanup], "The draft transaction could not be stopped."));
      }
      fail(error);
    };
    const timer = setTimeout(
      () => stop(new Error("The browser did not finish the local draft transaction in time.")),
      8000,
    );
    request.onblocked = () => fail(new Error("Another window is blocking the local draft database."));
    request.onerror = () => fail(request.error);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => {
      const db = request.result;
      try {
        if (stopped) return;
        const tx = db.transaction(STORE, "readwrite", { durability: "strict" });
        active = tx;
        tx.onabort = () => fail(tx.error ?? new Error("The browser aborted the local draft transaction."));
        const store = tx.objectStore(STORE);
        // Timestamp-prefixed keys let us collect abandoned transfers without loading their images.
        store.delete(IDBKeyRange.upperBound(new Date(Date.now() - DAY).toISOString()));
        const result = run(store);
        tx.oncomplete = () => {
          clearTimeout(timer);
          resolve(result.result);
        };
      } catch (error) {
        stop(error);
      } finally {
        db.close();
      }
    };
  });
}

const draftDevice: DraftDevice = {
  async save(snapshot) {
    const id = `${new Date().toISOString()}/${identifier()}`;
    await transaction((store) => store.add(snapshot, id));
    return id;
  },
  take: (id) =>
    transaction<unknown>((store) => {
      const read = store.get(id);
      store.delete(id);
      return read;
    }),
  async drop(id) {
    await transaction((store) => store.delete(id));
  },
};
