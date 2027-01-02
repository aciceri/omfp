/**
 * Models of a thread, kernel side (DMN-943..DMN-945): `thread.models`, `thread.set_model`, `thread.thinking_levels` and
 * `thread.set_thinking` go to the thread's host (started when needed, `pi/features/models.ts`); a model or thinking level
 * the host applied is stored (only what was set: a thread never set keeps following the daemon's default model) in the
 * table `thread_models`, which the host reads back when it starts (`models.thread_choice`, its own thread only), so a
 * thread keeps its choice across restarts. `threads.create`'s `model` and `thinkingLevel` are stored the same way
 * before the new thread's host starts (`createdChoice`, `rememberCreatedChoice`), so its first prompt uses them; what
 * the call leaves unset comes from the workspace's `agents.model` and `agents.thinkingLevel` (`rememberWorkspaceChoice`,
 * DMN-1362), stored the same way, so a later change of those settings leaves the thread as it is.
 */

import { join } from "node:path";
import type { AgentsSettings, AvailableModels, Empty } from "@omfp/protocol";
import type { KernelContext, Principal } from "../../kernel/context.ts";
import { Params } from "../../kernel/errors.ts";
import type { Migrations } from "../../kernel/store.ts";
import { LONG_CALL_DEADLINE_MS } from "../../kernel/threads.ts";
import {
  isLevel,
  MODEL_APPLIED_NOTICE,
  type ModelChoiceState,
  ModelHostMethods,
  RECOVERED_CHOICE_METHOD,
  STORED_CHOICE_METHOD,
  type StoredModelChoice,
  SUCCESSOR_CHOICE_METHOD,
} from "../../pi/features/models.ts";
import { createModelRuntime } from "../../pi/models.ts";
import { RpcFailure } from "../../rpc.ts";
import { type DeclaredSettings, mergeSettings } from "../../workspace/settings.ts";

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS thread_models (
    thread_id TEXT PRIMARY KEY,
    provider TEXT,
    model_id TEXT,
    thinking_level TEXT
  )`,
];

/** What the store runs for it (`Feature.migrations`). */
export const migrations: Migrations = { models: MIGRATIONS };

/**
 * External callers wait for daemon-wide declarations. An init plugin may call the kernel while it loads, so a user
 * or workspace principal can only use declarations already published; waiting in that case can deadlock the host.
 */
export async function modelDeclarationsReady(k: KernelContext, principal: Principal): Promise<void> {
  if (principal.kind === "window" || principal.kind === "agent") await k.user.ready();
}

/** `threads.create`'s `model` (`provider/id` of pi's catalog) and `thinkingLevel`, checked; `undefined` fields absent. */
export async function createdChoice(
  k: KernelContext,
  params: Params,
  principal: Principal,
): Promise<Partial<StoredModelChoice>> {
  const choice: Partial<StoredModelChoice> = {};
  const model = params.optionalString("model");
  if (model !== undefined) {
    const slash = model.indexOf("/");
    const provider = model.slice(0, slash);
    const modelId = model.slice(slash + 1);
    if (slash <= 0 || modelId === "") throw params.invalid("`model` must be `provider/id`");
    await modelDeclarationsReady(k, principal);
    const runtime = await createModelRuntime(join(k.paths.dataDir, "pi-agent"), k.user.registry.modelProviders);
    if (runtime.getModel(provider, modelId) === undefined) throw params.invalid(`unknown model \`${model}\``);
    choice.provider = provider;
    choice.modelId = modelId;
  }
  const level = params.raw("thinkingLevel");
  if (level !== undefined && level !== null) {
    if (typeof level !== "string" || !isLevel(level))
      throw params.invalid(`unknown thinking level \`${String(level)}\``);
    choice.thinkingLevel = level;
  }
  return choice;
}

/**
 * Stores the choice of a thread just created, which its host applies when it starts; a choice without a thinking
 * level keeps the one the thread already has (a child's, copied from its parent).
 */
export function rememberCreatedChoice(k: KernelContext, threadId: string, choice: Partial<StoredModelChoice>): void {
  if (choice.modelId === undefined && choice.thinkingLevel === undefined) return;
  k.store.db
    .query(
      `INSERT INTO thread_models (thread_id, provider, model_id, thinking_level) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (thread_id) DO UPDATE SET provider = ?2, model_id = ?3, thinking_level = COALESCE(?4, thinking_level)`,
    )
    .run(threadId, choice.provider ?? null, choice.modelId ?? null, choice.thinkingLevel ?? null);
}

/**
 * The `agents` settings a thread created now in workspace `workspaceId` takes its default model from (DMN-1362), as
 * known without waiting: its workspace's while that host runs, else the user's init file's (all a workspace just made
 * declares).
 */
export function agentsNow(k: KernelContext, workspaceId: string): AgentsSettings | undefined {
  const workspace = k.workspaces.get(workspaceId);
  const registry = workspace?.host.state === "running" ? workspace.registry : k.user.registry;
  return registry.settings.reduce<DeclaredSettings>((all, { declared }) => mergeSettings(all, declared), {}).agents;
}

/**
 * {@link agentsNow} for a thread `principal` creates: a window or an agent first waits for the workspace's host (and
 * the user's), so a daemon just started takes the workspace's own settings. Plugin code (`ctx.call` of a workspace or
 * the user host) never waits: its own host's start may be what awaits this call.
 */
export async function creationAgents(
  k: KernelContext,
  workspaceId: string,
  principal: Principal,
): Promise<AgentsSettings | undefined> {
  if (principal.kind === "window" || principal.kind === "agent") {
    await k.workspaces.get(workspaceId)?.started();
    await k.user.ready();
  }
  return agentsNow(k, workspaceId);
}

/**
 * Fills in the choice of thread `threadId`, just created, from its workspace's `agents.model` and
 * `agents.thinkingLevel` (DMN-1362), where neither the creating call nor its parent gave one: what is stored stays.
 */
export function rememberWorkspaceChoice(k: KernelContext, threadId: string, agents: AgentsSettings | undefined): void {
  const model = agents?.model ?? undefined;
  const level = agents?.thinkingLevel ?? undefined;
  if (model === undefined && level === undefined) return;
  const slash = model?.indexOf("/") ?? -1;
  const provider = model === undefined ? null : model.slice(0, slash);
  const modelId = model === undefined ? null : model.slice(slash + 1);
  // The provider and the id go together: either both stored ones stay, or both of the workspace's are taken.
  k.store.db
    .query(
      `INSERT INTO thread_models (thread_id, provider, model_id, thinking_level) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (thread_id) DO UPDATE SET
         provider = CASE WHEN model_id IS NULL THEN ?2 ELSE provider END,
         model_id = COALESCE(model_id, ?3),
         thinking_level = COALESCE(thinking_level, ?4)`,
    )
    .run(threadId, provider, modelId, level ?? null);
}

/** Gives thread `to`, just created, the stored choice of thread `from`, if any: a child runs its creator's model. */
export function copyStoredChoice(k: KernelContext, from: string, to: string): void {
  k.store.db
    .query(
      `INSERT OR REPLACE INTO thread_models (thread_id, provider, model_id, thinking_level)
       SELECT ?2, provider, model_id, thinking_level FROM thread_models WHERE thread_id = ?1`,
    )
    .run(from, to);
}

/** Gives thread `threadId`, just created, thinking level `level` over the choice it got, which its host applies. */
export function rememberCreatedThinking(k: KernelContext, threadId: string, level: string): void {
  k.store.db
    .query(
      `INSERT INTO thread_models (thread_id, thinking_level) VALUES (?1, ?2)
       ON CONFLICT (thread_id) DO UPDATE SET thinking_level = ?2`,
    )
    .run(threadId, level);
}

export function installThreadModels(k: KernelContext): void {
  k.store.migrate("models", MIGRATIONS);
  const db = k.store.db;
  const select = db.query<StoredModelChoice, [string]>(
    "SELECT provider, model_id AS modelId, thinking_level AS thinkingLevel FROM thread_models WHERE thread_id = ?",
  );
  const storeModel = db.query<unknown, [string, string, string, string]>(
    `INSERT INTO thread_models (thread_id, provider, model_id, thinking_level) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (thread_id) DO UPDATE SET provider = ?2, model_id = ?3, thinking_level = ?4`,
  );
  const storeThinking = db.query<unknown, [string, string]>(
    `INSERT INTO thread_models (thread_id, thinking_level) VALUES (?1, ?2)
     ON CONFLICT (thread_id) DO UPDATE SET thinking_level = ?2`,
  );

  k.threads.extendInit(() => ({ modelProviders: k.user.registry.modelProviders ?? [] }));
  k.methods.define("thread.models", async (params): Promise<AvailableModels> => {
    const thread = k.threads.require(new Params("thread.models", params).string("threadId"));
    // Listing checks every provider's login, which may refresh a token over the network.
    return (await thread.call(ModelHostMethods.list, null, LONG_CALL_DEADLINE_MS)) as AvailableModels;
  });
  k.methods.define("thread.set_model", async (params): Promise<Empty> => {
    const checked = new Params("thread.set_model", params);
    const thread = k.threads.require(checked.string("threadId"));
    const choice = { provider: checked.string("provider"), modelId: checked.string("modelId") };
    const state = (await thread.call(ModelHostMethods.set, choice, LONG_CALL_DEADLINE_MS)) as ModelChoiceState;
    // Switching models may clamp the thinking level: both are kept as the host applied them.
    storeModel.run(thread.id, choice.provider, choice.modelId, state.thinkingLevel);
    thread.notify(MODEL_APPLIED_NOTICE, null);
    return {};
  });
  k.methods.define("thread.thinking_levels", async (params) => {
    const thread = k.threads.require(new Params("thread.thinking_levels", params).string("threadId"));
    return thread.call(ModelHostMethods.levels, null);
  });
  k.methods.define("thread.set_thinking", async (params): Promise<Empty> => {
    const checked = new Params("thread.set_thinking", params);
    const thread = k.threads.require(checked.string("threadId"));
    const level = checked.string("level");
    const state = (await thread.call(ModelHostMethods.setThinking, { level })) as ModelChoiceState;
    storeThinking.run(thread.id, state.thinkingLevel);
    return {};
  });
  k.methods.define(STORED_CHOICE_METHOD, (params, call): StoredModelChoice | null => {
    const threadId = ownThread(STORED_CHOICE_METHOD, params, call.principal).string("threadId");
    return select.get(threadId);
  });
  // The host may have awaited credential refresh. Keep any intervening explicit model or thinking choice (DMN-1706).
  const commitSuccessor = db.transaction(
    (
      threadId: string,
      expected: StoredModelChoice | null,
      provider: string,
      modelId: string,
      thinkingLevel: string,
    ) => {
      const current = select.get(threadId);
      if (
        (current === null) !== (expected === null) ||
        current?.provider !== expected?.provider ||
        current?.modelId !== expected?.modelId ||
        current?.thinkingLevel !== expected?.thinkingLevel
      )
        return false;
      storeModel.run(threadId, provider, modelId, thinkingLevel);
      return true;
    },
  );
  k.methods.define(SUCCESSOR_CHOICE_METHOD, (params, call): boolean => {
    const checked = ownThread(SUCCESSOR_CHOICE_METHOD, params, call.principal);
    const threadId = checked.string("threadId");
    // Agent protocol tools share the host's principal but cannot run during model restore, before session_start.
    if (k.threads.require(threadId).hostState !== "starting") {
      throw new RpcFailure("unauthorized", `${SUCCESSOR_CHOICE_METHOD} is only for startup model restore`);
    }
    const expected = checked.optionalObject("expected");
    return commitSuccessor.immediate(
      threadId,
      expected === undefined
        ? null
        : {
            provider: expected.optionalString("provider") ?? null,
            modelId: expected.optionalString("modelId") ?? null,
            thinkingLevel: expected.optionalString("thinkingLevel") ?? null,
          },
      checked.string("provider"),
      checked.string("modelId"),
      checked.string("thinkingLevel"),
    );
  });
  // Once found, remember a retired selection reconstructed from pi's history (DMN-1708). Do not overwrite an
  // explicit model or thinking level already persisted for the thread.
  const recover = db.query(
    `INSERT INTO thread_models (thread_id, provider, model_id, thinking_level) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (thread_id) DO UPDATE SET provider = ?2, model_id = ?3,
       thinking_level = COALESCE(thinking_level, ?4) WHERE model_id IS NULL`,
  );
  k.methods.define(RECOVERED_CHOICE_METHOD, (params, call): Empty => {
    const checked = ownThread(RECOVERED_CHOICE_METHOD, params, call.principal);
    const level = checked.optionalString("thinkingLevel");
    recover.run(checked.string("threadId"), checked.string("provider"), checked.string("modelId"), level ?? null);
    return {};
  });
}

function ownThread(method: string, raw: unknown, principal: Principal): Params {
  const params = new Params(method, raw);
  if (principal.kind !== "agent" || principal.threadId !== params.string("threadId")) {
    throw new RpcFailure("unauthorized", `${method} is for the thread's own host`);
  }
  return params;
}
