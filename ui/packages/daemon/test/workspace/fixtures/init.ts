/**
 * An example workspace init file (`<workspace>/.omfp/init.ts`), type-checked against `@omfp/daemon/workspace`: it
 * defines two methods the kernel can call through `workspace.call`. Editing the file reloads it; removing a definition
 * removes the method.
 */

import type { Context } from "@omfp/daemon/workspace";

export default function apply(ctx: Context): void {
  ctx.methods.define<{ name: string }>("hello", ({ name }) => `hello ${name} from ${ctx.omfp.workspaceId}`);
  ctx.methods.define("folder", () => ctx.omfp.path);
}
