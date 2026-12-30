/** PRT-633, UI-1728: a public import identifier, shared by the user host and the Electron process. */
import { createHash } from "node:crypto";

export function remoteIndexMethod(origin: string, name: string): string {
  return `remote.index.${createHash("sha256")
    .update(JSON.stringify([origin, name]))
    .digest("hex")}`;
}
