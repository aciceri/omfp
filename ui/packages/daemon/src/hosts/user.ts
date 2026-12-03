/**
 * The user host (DMN-1205): one supervised worker per daemon running the workspace host's machinery without a
 * workspace. Its `init` loads the user's init file alone (`workspace/init-files.ts`), sends the first
 * `workspace.registry` notice and answers `WorkspaceReady`; `workspace.reload` loads it again. The kernel reads its
 * daemon-wide declarations (`ctx.settings`, `ctx.keys.bind`), so they apply before any workspace exists. There is no
 * `ctx.omfp` nor `ctx.call` here: a plugin that injects them waits, without error, and loads in workspaces only. No
 * method, eval, job or hook runs here; the workspace hosts load the same file for those.
 */

import { dirname } from "node:path";
import { Context } from "cordis";
import { type UserInit, WorkspaceMethods, WorkspaceNotices, type WorkspaceReady } from "../contracts.ts";
import { serveHost } from "../supervisor.ts";
import { InitFiles } from "../workspace/init-files.ts";
import { Loader } from "../workspace/loader.ts";
import { Declarations, Origins } from "../workspace/registry.ts";
import { provideServices } from "../workspace/services.ts";

serveHost<UserInit>(async (endpoint, init): Promise<WorkspaceReady> => {
  const declarations = new Declarations((registry) => endpoint.notify(WorkspaceNotices.registry, registry));
  const origins = new Origins(dirname(init.userInit));
  const root = new Context();
  provideServices(root, { declarations, origins }, { daemonWide: () => true });
  const initFiles = new InitFiles(root, origins, new Loader(init.cacheDir), [init.userInit], false);
  const load = async (): Promise<WorkspaceReady> => {
    const ready = await initFiles.load();
    declarations.setErrors(ready.errors);
    return ready;
  };
  endpoint.handle(WorkspaceMethods.reload, load);
  const ready = await load();
  declarations.publish();
  return ready;
});
