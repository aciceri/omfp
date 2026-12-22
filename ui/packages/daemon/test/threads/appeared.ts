/** Waits for a file a host worker writes, without polling (DMN-1710). */

import { existsSync, watch } from "node:fs";
import { join } from "node:path";

/** Resolves once `file` exists in `dir`. */
export function appeared(dir: string, file: string): Promise<void> {
  return new Promise((resolve) => {
    const watcher = watch(dir, () => {
      if (!existsSync(join(dir, file))) return;
      watcher.close();
      resolve();
    });
    if (existsSync(join(dir, file))) {
      watcher.close();
      resolve();
    }
  });
}
