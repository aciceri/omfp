/**
 * An example workspace init file (`<workspace>/.omfp/init.ts`), type-checked against `@omfp/daemon/workspace`: two
 * methods the kernel can call through `workspace.call`, a view, a widget, a key binding, a job and an approval rule.
 * Editing the file does nothing until the workspace reloads it; then whatever it no longer declares disappears.
 */

import type { Context } from "@omfp/daemon/workspace";

export default function apply(ctx: Context): void {
  ctx.methods.define<{ name: string }>("hello", ({ name }) => `hello ${name} from ${ctx.omfp.workspaceId}`);
  ctx.methods.define("folder", () => ctx.omfp.path);

  ctx.widgets.define("changes", "./widgets/changes/index.tsx");
  ctx.views.define("review", { title: "Review", layout: ["row", { sizes: [3, 2] }, "omfp:chat", "changes"] });
  ctx.keys.bind("spc g r", "view.switch", "review");
  ctx.jobs.define("nightly", { schedule: "0 2 * * *", prompt: { text: "Summarize yesterday's commits." } });

  ctx.on("tool/before", ({ tool, args }) => {
    const command = typeof args === "object" && args !== null && "command" in args ? args.command : undefined;
    return tool === "bash" && typeof command === "string" && /git push --force\b/.test(command)
      ? { ask: "Force push?" }
      : undefined;
  });
}
