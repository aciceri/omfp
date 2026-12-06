/** The default flavor's file previews (UI-1264), delivered as a window module by the daemon. */

import { fileURLToPath } from "node:url";
import type { Context } from "@omfp/daemon/workspace";

const WINDOW_MODULE = fileURLToPath(new URL("./window/index.ts", import.meta.url));

export const fileViewersPlugin = {
  name: "flavor-file-viewers",
  apply(ctx: Context): void {
    ctx.window.load(WINDOW_MODULE);
  },
};
