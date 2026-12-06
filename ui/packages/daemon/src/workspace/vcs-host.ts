/**
 * Provider operations in the workspace or user host (DMN-1470..DMN-1474). Raw base blobs move over RPC in
 * bounded, pull-driven chunks. The first pass hashes the snapshot; subsequent pulls reopen those exact bytes.
 */

import { homedir } from "node:os";
import { VcsMethods } from "../contracts.ts";
import { complete } from "../features/files/complete.ts";
import { findFile } from "../features/files/find.ts";
import { WorkspaceTreeCache } from "../features/files/trees.ts";
import { type Endpoint, RpcFailure } from "../rpc.ts";
import type { Declarations } from "./registry.ts";
import { type BaseData, baseFile, marksRoot, type VcsBlob } from "./vcs.ts";

export interface BaseRequest {
  full: string;
  keep?: number;
  raw?: true;
}

export interface BaseAnswer {
  root: string;
  data?: BaseData;
  token?: string;
}

export interface FindRequest {
  query: string;
  mentioned: string[];
  fuzzy: boolean;
}

const CHUNK_BYTES = 64 * 1024;
const MAX_STREAMS = 64;
const IDLE_MS = 30_000;

interface OpenBlob {
  blob: VcsBlob;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  pending?: Uint8Array;
  timer?: ReturnType<typeof setTimeout>;
}

/** A snapshot token cannot be reused after a host restart, and abandoned streams expire. */
class BaseStreams {
  readonly #open = new Map<string, OpenBlob>();

  add(blob: VcsBlob): string {
    if (this.#open.size >= MAX_STREAMS) throw new RpcFailure("limit_reached", "too many open base snapshots");
    const id = crypto.randomUUID();
    const entry = { blob };
    this.#open.set(id, entry);
    this.touch(id, entry);
    return id;
  }

  private touch(id: string, entry: OpenBlob): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this.close(id), IDLE_MS);
  }

  async pull(id: string): Promise<Uint8Array | null> {
    const entry = this.#open.get(id);
    if (!entry) throw new RpcFailure("not_found", "base snapshot is no longer open");
    this.touch(id, entry);
    try {
      while (entry.pending === undefined || entry.pending.length === 0) {
        entry.reader ??= entry.blob().getReader();
        const { done, value } = await entry.reader.read();
        if (!this.#open.has(id)) throw new RpcFailure("not_found", "base snapshot is no longer open");
        if (done) {
          this.close(id);
          return null;
        }
        entry.pending = value;
      }
      const result = Uint8Array.from(entry.pending.subarray(0, CHUNK_BYTES));
      entry.pending = entry.pending.subarray(result.length);
      return result;
    } catch (error) {
      this.close(id);
      throw error;
    }
  }

  close(id: string): void {
    const entry = this.#open.get(id);
    if (!entry) return;
    this.#open.delete(id);
    clearTimeout(entry.timer);
    void entry.reader?.cancel().catch(() => {});
  }
}

export function registerVcsHost(endpoint: Endpoint, declarations: Declarations, folder?: string): void {
  const providers = () => declarations.vcs.ordered().map(([, { value }]) => value);
  endpoint.handle(VcsMethods.complete, (params) => {
    const active = providers();
    return complete(params as string, homedir(), (path) => marksRoot(active, path));
  });
  if (folder === undefined) return;

  const cache = new WorkspaceTreeCache(providers);
  endpoint.handle(VcsMethods.find, (params) => {
    const { query, mentioned, fuzzy } = params as FindRequest;
    return findFile(folder, query, new Set(mentioned), fuzzy, cache);
  });

  const streams = new BaseStreams();
  endpoint.handle(VcsMethods.base, async (params): Promise<BaseAnswer | undefined> => {
    const { full, keep, raw } = params as BaseRequest;
    const base = await baseFile(providers(), full, keep);
    if (!base) return undefined;
    const { root, data, blob } = base;
    return {
      root,
      ...(data === undefined ? {} : { data }),
      ...(raw && blob !== undefined ? { token: streams.add(blob) } : {}),
    };
  });
  endpoint.handle(VcsMethods.pull, (params) => streams.pull(params as string));
  endpoint.handle(VcsMethods.close, (params) => streams.close(params as string));
}
