/**
 * File access in the SDK: find, read, cache, save and follow workspace files (AGT-027, UI-110, UI-392, UI-731),
 * get a URL for their raw bytes (UI-540), or upload one for an agent (UI-2092). The hooks do not open, select or close tabs.
 */

import { CallError } from "@omfp/client";
import type { FileCandidates, FileContent } from "@omfp/protocol";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { strings } from "../strings/index.ts";
import { errorMessage, useCurrentWorkspaceId } from "./actions.ts";
import { useChangeRuns } from "./change-runs.ts";
import type { FileViewer } from "./file-viewers.ts";
import { useCall, useSnapshot } from "./hooks.ts";
import { type OmfpHost, useHost } from "./host.tsx";
import { isObject } from "./json.ts";
import type { AttachedFile } from "./keys.ts";
import { type ResultCache, resultKey } from "./results.ts";
import { WidgetScope } from "./widget.ts";

/** The current workspace's contributed preview for a lower-case extension (UI-1266), if any. */
export function useFileViewer(extension: string | undefined): FileViewer | undefined {
  const { fileViewers } = useHost();
  const workspaceId = useCurrentWorkspaceId();
  return useSyncExternalStore(fileViewers.subscribe, () => fileViewers.get(extension, workspaceId));
}

/** The latest answer of {@link useFindFile}: what `workspaces.find_file` found for `query`, or why it failed. */
export interface FoundFiles {
  readonly workspaceId: string;
  readonly query: string;
  readonly result: FileCandidates | undefined;
  readonly error: string | undefined;
}

/**
 * The files of workspace `workspaceId` that `workspaces.find_file { fuzzy: true }` (DMN-1472, UI-731) finds for `query`,
 * those the tool cards of thread `threadId` name first: the latest answer, which may be for an earlier query or
 * workspace. Nothing is asked without a workspace or a query; `delay` (stable across renders) schedules each request
 * and returns its cancel. An answer arriving after the query, workspace or thread changed is dropped.
 */
export function useFindFile(
  workspaceId: string | undefined,
  threadId: string | undefined,
  query: string | undefined,
  delay?: (ask: () => void) => () => void,
): FoundFiles | undefined {
  const host = useHost();
  const [found, setFound] = useState<FoundFiles>();
  useEffect(() => {
    if (workspaceId === undefined || query === undefined) {
      return undefined;
    }
    let live = true;
    const ask = () => {
      host.client
        .call("workspaces.find_file", {
          workspaceId,
          query,
          fuzzy: true,
          ...(threadId === undefined ? {} : { threadId }),
        })
        .then(
          (result) => {
            if (live) setFound({ workspaceId, query, result, error: undefined });
          },
          (error: unknown) => {
            if (live) setFound({ workspaceId, query, result: undefined, error: errorMessage(error) });
          },
        );
    };
    const cancel = delay?.(ask);
    if (delay === undefined) ask();
    return () => {
      live = false;
      cancel?.();
    };
  }, [host, delay, workspaceId, threadId, query]);
  return found;
}

export type FileLoadStatus = "loading" | "ready" | "missing" | "error";

/** The outcome of {@link FileState.save}. */
export type SaveResult =
  | { readonly ok: true; readonly file: FileContent }
  /** `conflict`: the file no longer has the expected hash (DMN-090); nothing was written. */
  | { readonly ok: false; readonly conflict: boolean; readonly error: string };

export interface FileState {
  readonly status: FileLoadStatus;
  /** The latest version read (`undefined` while loading, missing or failed). */
  readonly file: FileContent | undefined;
  readonly error: string | undefined;
  /** The first read since the widget mounted (or the path changed) is on its way: `file`, when `status` is `ready`,
   * is the window's last copy, read by an earlier mount (UI-392). */
  readonly refreshing: boolean;
  /** Reads the file again now, base text included. */
  reload(): void;
  /** Writes `content` if the file still has `expectedHash` (default: the hash of `file`). */
  save(content: string, expectedHash?: string): Promise<SaveResult>;
}

/** The daemon's error code of a failed call (`not_found`, `conflict`, …); `undefined` for other failures. */
export function errorCode(error: unknown): string | undefined {
  return error instanceof CallError && error.failure.kind === "daemon" ? error.failure.error.code : undefined;
}

interface Loaded {
  /** The file's cache key ({@link resultKey}): the workspace, widget and path the state is of. */
  readonly key: string;
  readonly status: FileLoadStatus;
  readonly file: FileContent | undefined;
  readonly error: string | undefined;
  readonly refreshing: boolean;
}

/** What a mount shows before its first read answers: the window's last copy of the file, else `loading`. */
function startOf(results: ResultCache, key: string): Loaded {
  const cached = results.get(key)?.value as FileContent | undefined;
  return cached === undefined
    ? { key, status: "loading", file: undefined, error: undefined, refreshing: true }
    : { key, status: "ready", file: cached, error: undefined, refreshing: true };
}

/**
 * A file of the current workspace (`workspaces.read_file`, DMN-1471), or, by an absolute path, a file outside its folder,
 * read-only (`file.outside`, DMN-310). With `follow` (the default) it is checked again by the host's poll (`knownHash`,
 * so an unchanged file costs no transfer; `knownBaseHash` for a file in a repository, so a commit made anywhere
 * refreshes its base text) and read again whenever an `edit`, `write` or `bash` run of the selected thread ends.
 * Until the first read answers, the window's last copy read by the same widget instance shows, `refreshing` (UI-392).
 */
export function useFile(path: string, { follow = true }: { readonly follow?: boolean } = {}): FileState {
  const host = useHost();
  const call = useCall();
  const workspaceId = useCurrentWorkspaceId();
  const key = resultKey(useContext(WidgetScope), "workspaces.read_file", `${workspaceId ?? ""}\u0000${path}`);
  const [loaded, setLoaded] = useState<Loaded>(() => startOf(host.results, key));
  const current = useRef<FileContent | undefined>(undefined);
  /** The key {@link current} belongs to. */
  const currentKey = useRef<string | undefined>(undefined);
  // Results of an older path or workspace are dropped.
  const generation = useRef(0);
  const read = useCallback(
    async (check: boolean) => {
      const asked = generation.current;
      if (workspaceId === undefined) {
        setLoaded({
          key,
          status: "error",
          file: undefined,
          error: strings.shell.files.noWorkspace(path),
          refreshing: false,
        });
        return;
      }
      const known = check ? current.current : undefined;
      try {
        const file = await call("workspaces.read_file", {
          workspaceId,
          path,
          ...(known === undefined ? {} : { knownHash: known.hash }),
          ...(known?.root == null ? {} : { knownBaseHash: known.baseHash ?? "" }),
        });
        if (asked !== generation.current || file.unchanged === true) {
          return;
        }
        current.current = file;
        host.results.set(key, file);
        setLoaded({ key, status: "ready", file, error: undefined, refreshing: false });
      } catch (error) {
        if (asked !== generation.current) {
          return;
        }
        if (errorCode(error) === "not_found") {
          current.current = undefined;
          host.results.delete(key);
          setLoaded({ key, status: "missing", file: undefined, error: errorMessage(error), refreshing: false });
        } else if (!check) {
          setLoaded({ key, status: "error", file: current.current, error: errorMessage(error), refreshing: false });
        }
      }
    },
    [call, host, key, workspaceId, path],
  );

  // On mount, a new path or workspace, and when a hidden view shows again (UI-390): read, showing meanwhile what was
  // shown (the same file) or the window's last copy (another one).
  useEffect(() => {
    generation.current++;
    if (currentKey.current !== key) {
      currentKey.current = key;
      current.current = host.results.get(key)?.value as FileContent | undefined;
    }
    setLoaded((previous) =>
      previous.key !== key
        ? startOf(host.results, key)
        : previous.refreshing
          ? previous
          : { ...previous, refreshing: true },
    );
    void read(false);
  }, [host, key, read]);

  useEffect(() => (follow ? host.filePoll(() => void read(true)) : undefined), [host, follow, read]);

  // The end of a run that may have changed files (an agent's edit, a commit): read again, base text included.
  const runs = useChangeRuns(follow);
  const seenRuns = useRef(runs);
  useEffect(() => {
    if (runs !== seenRuns.current) {
      seenRuns.current = runs;
      void read(false);
    }
  }, [runs, read]);

  const save = useCallback(
    async (content: string, expectedHash?: string): Promise<SaveResult> => {
      const file = current.current;
      if (workspaceId === undefined || file === undefined) {
        return { ok: false, conflict: false, error: strings.shell.file.loading };
      }
      try {
        const written = await call("workspaces.write_file", {
          workspaceId,
          path: file.path,
          content,
          expectedHash: expectedHash ?? file.hash,
        });
        const saved: FileContent = {
          ...file,
          content,
          hash: written.hash,
          size: written.size,
          unchanged: false,
          truncated: false,
        };
        current.current = saved;
        host.results.set(key, saved);
        setLoaded({ key, status: "ready", file: saved, error: undefined, refreshing: false });
        return { ok: true, file: saved };
      } catch (error) {
        return { ok: false, conflict: errorCode(error) === "conflict", error: errorMessage(error) };
      }
    },
    [call, host, key, workspaceId],
  );

  return useMemo(() => {
    const { status, file, error, refreshing } = loaded;
    return { status, file, error, refreshing, reload: () => void read(false), save };
  }, [loaded, read, save]);
}

/**
 * The URL of the raw bytes of `path` in workspace `workspaceId` (DMN-250): `<fileBase>/<workspaceId>/<path>`, each
 * path segment percent-encoded and the slashes kept, so an absolute path keeps its leading one.
 */
export function fileUrl(fileBase: string, workspaceId: string, path: string): string {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  return `${fileBase}/${encodeURIComponent(workspaceId)}/${encoded}`;
}

/** The `fileBase` of the latest `system.hello` (PRT-150), kept while reconnecting. */
function useFileBase(): string | undefined {
  const current = useSnapshot((snapshot) =>
    snapshot.connection.kind === "connected" ? snapshot.connection.hello.fileBase : undefined,
  );
  const latest = useRef(current);
  if (current !== undefined) {
    latest.current = current;
  }
  return latest.current;
}

/**
 * The URL of the raw bytes of a file of the current workspace (UI-540, DMN-250), for `<video>`, `<audio>`, `<img>` or
 * `fetch`: `path` as `useFile` takes it (an absolute path outside the workspace folder too, DMN-314), served with its
 * type, byte ranges and cache validators. `undefined` without
 * a current workspace or before the first `system.hello`. The URL carries a secret of this daemon's run instead of
 * the token, so it works where no header can be set; keep it inside the window.
 */
export function useFileUrl(path: string): string | undefined {
  const workspaceId = useCurrentWorkspaceId();
  const base = useFileBase();
  return base === undefined || workspaceId === undefined || path === "" ? undefined : fileUrl(base, workspaceId, path);
}

/**
 * Gives `file`, of any kind, to the agents of `workspaceId`: the daemon keeps it on its own machine (DMN-2093), and a
 * message can name the answered path. Rejects with a sentence for the user.
 */
export async function uploadFile(host: OmfpHost, workspaceId: string, file: File): Promise<AttachedFile> {
  const text = strings.chat.composer.upload;
  const { connection } = host.client.model;
  if (connection.kind !== "connected") throw new Error(text.offline);
  const url = `${connection.hello.fileBase}/${encodeURIComponent(workspaceId)}?name=${encodeURIComponent(file.name)}`;
  // The browser says no more than that the request failed: the connection went, or the file can no longer be read.
  const response = await fetch(url, { method: "PUT", body: file }).catch(() => {
    throw new Error(text.interrupted);
  });
  // A daemon from before uploads, still running behind a newer window.
  if (response.status === 405) throw new Error(text.outdated);
  if (!response.ok) throw new Error((await response.text().catch(() => "")) || text.refused(response.status));
  const kept: unknown = await response.json().catch(() => undefined);
  if (!isObject(kept) || typeof kept.path !== "string") throw new Error(text.refused(response.status));
  return { name: file.name, path: kept.path, size: file.size };
}
