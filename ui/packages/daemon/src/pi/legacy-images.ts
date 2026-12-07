/**
 * Resolve omp's content-addressed image blocks in pi's request context (DMN-1479). omp wrote raw bytes at
 * `blobs/<sha256>`; extension-suffixed files were for display only. Look only in omfp's former profile,
 * where the old migration also brought blobs from earlier installs. Never touch standalone omp or the transcript.
 */

import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BLOB_REF = /^blob:sha256:([a-f0-9]{64})$/;
// A corrupt file must not cause an unbounded allocation in a thread host.
const MAX_BLOB_BYTES = 20 * 1024 * 1024;

/** The daemon's pi agent directory and former omp profile are siblings in its data directory. */
export function restoreLegacyImages(pi: ExtensionAPI, agentDir: string): void {
  const profile = join(agentDir, "..", "omp-profile");
  const stores = [join(profile, "agent", "blobs"), join(profile, "xdg", "data", "omp", "blobs")];

  pi.on("context", async ({ messages }) => {
    // Pi deep-clones the messages for this hook. Only change that copy, not the live or saved history.
    // Reuse reads within one request, but don't pin image data (or misses) for the life of the host.
    const resolved = new Map<string, string | undefined>();
    let changed = false;
    for (const message of messages) {
      if (message.role !== "toolResult" && message.role !== "user") continue;
      if (!Array.isArray(message.content)) continue;
      for (const [index, block] of message.content.entries()) {
        if (block.type !== "image" || typeof block.data !== "string" || !block.data.startsWith("blob:")) continue;
        changed = true;
        const hash = BLOB_REF.exec(block.data)?.[1];
        if (hash === undefined) {
          message.content[index] = { type: "text", text: "[image unavailable: malformed blob reference]" };
          continue;
        }
        if (!resolved.has(hash)) resolved.set(hash, await loadBlob(stores, hash));
        const data = resolved.get(hash);
        message.content[index] =
          data === undefined ? { type: "text", text: `[image unavailable: ${block.data}]` } : { ...block, data };
      }
    }
    return changed ? { messages } : undefined;
  });
}

async function loadBlob(stores: readonly string[], hash: string): Promise<string | undefined> {
  for (const store of stores) {
    try {
      // Only a regular file can be a blob. Don't follow a hash-named symlink or block opening a FIFO.
      const file = await open(join(store, hash), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stats = await file.stat();
        const { size } = stats;
        if (!stats.isFile() || size === 0 || size > MAX_BLOB_BYTES) continue;
        const bytes = Buffer.alloc(size);
        let offset = 0;
        while (offset < size) {
          const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        if (offset === size && new Bun.SHA256().update(bytes).digest("hex") === hash) return bytes.toString("base64");
      } finally {
        await file.close();
      }
    } catch {
      // A missing or unreadable candidate must not block the rest of the prompt.
    }
  }
  return undefined;
}
