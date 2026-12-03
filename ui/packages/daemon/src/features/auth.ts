/**
 * Credentials and models (#396, D-35): `auth.providers`, `auth.status`, `auth.models`, `auth.login`,
 * `auth.login_cancel`, `auth.logout`, `auth.importable`, `auth.import`, and the models of a thread (`thread.models`,
 * `thread.set_model`, `thread.thinking_levels`, `thread.set_thinking`, `auth/models.ts`). Credentials are omfp's own,
 * `<data>/pi-agent/auth.json` in pi's format (`pi/models.ts`); pi's own `~/.pi/agent/auth.json` is only read, by
 * `auth.importable` and `auth.import` (`auth/import.ts`). Logins run pi-ai's OAuth flows in the daemon, their steps shown
 * by a window (`auth/login.ts`). Every operation builds a fresh runtime (a few milliseconds), so each reads the
 * credentials file as it is now.
 */

import { join } from "node:path";
import type { AuthProviders, AuthStatus, AvailableModels, LoggedOut } from "@omfp/protocol";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { authFile, createModelRuntime, usableModels } from "../pi/models.ts";
import { RpcFailure } from "../rpc.ts";
import { importableLogins, importLogins } from "./auth/import.ts";
import { Logins } from "./auth/login.ts";
import { installThreadModels } from "./auth/models.ts";

export function install(k: KernelContext): void {
  const agentDir = join(k.paths.dataDir, "pi-agent");
  const runtime = () => createModelRuntime(agentDir);
  /** A daemon started with `--faux` has that scripted model, usable without credentials. */
  const faux = k.options.model !== undefined && "faux" in k.options.model ? 1 : 0;
  /** Counts the usable models and publishes a changed count on the `index` topic (PRT-141). */
  const count = async (): Promise<number> => {
    const models = (await usableModels(await runtime())).length + faux;
    if (k.index.state.models !== models) k.index.push({ kind: "models_changed", models });
    return models;
  };
  /** After a credential changed: a count windows follow is checked again (DMN-236). */
  const recount = () => {
    if (k.index.state.models === null || k.index.state.models === undefined) return;
    count().catch((error: unknown) => k.log(`auth: cannot count the usable models: ${String(error)}`));
  };
  const logins = new Logins(k, runtime, recount);

  k.methods.define("auth.providers", async (): Promise<AuthProviders> => {
    const models = await runtime();
    const providers = models.getProviders().filter((provider) => provider.auth.oauth !== undefined);
    return {
      providers: await Promise.all(
        providers.map(async (provider) => ({
          id: provider.id,
          name: provider.auth.oauth?.name ?? provider.name,
          available: true,
          authenticated: (await models.checkAuth(provider.id)) !== undefined,
        })),
      ),
    };
  });
  k.methods.define("auth.status", async (params): Promise<AuthStatus> => {
    new Params("auth.status", params ?? {}).optionalBoolean("recheck");
    return { models: await count(), keysFile: authFile(agentDir) };
  });
  k.methods.define(
    "auth.models",
    async (): Promise<AvailableModels> => ({ models: await usableModels(await runtime()) }),
  );
  k.methods.define("auth.login", (params, call) =>
    logins.login(new Params("auth.login", params).string("providerId"), call),
  );
  k.methods.define("auth.login_cancel", () => ({ providerId: logins.cancel() }));
  k.methods.define("auth.logout", async (params): Promise<LoggedOut> => {
    const providerId = new Params("auth.logout", params).string("providerId");
    if (logins.running !== undefined) throw new RpcFailure("conflict", "a login is running; log out after it ends");
    const models = await runtime();
    const removed = (await models.listCredentials()).filter((info) => info.providerId === providerId).length;
    await models.logout(providerId);
    const remaining = await models.checkAuth(providerId);
    recount();
    return { providerId, removed, remainingSource: remaining?.source ?? null };
  });
  k.methods.define("auth.importable", () => importableLogins());
  k.methods.define("auth.import", async () => {
    if (logins.running !== undefined) {
      throw new RpcFailure("conflict", "a login is running; copy pi's logins after it ends");
    }
    const copied = await importLogins(authFile(agentDir));
    if (copied.providers.length > 0) recount();
    return copied;
  });
  installThreadModels(k);
}
