/** Owned configuration. The client selects a grant, never supplies a home or store (DMN-1733, DMN-1807, DMN-1816, DMN-2030, DMN-2031). */
import { createHash } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { decode } from "@omfp/core";
import { HarnessAccess, type HarnessIdentity, HarnessKind, HarnessTools, ProfileName } from "@omfp/protocol";
import type { Binding } from "../agent/binding.ts";
import { field, path, reasonOf, settings } from "../operator.ts";
import { RpcFailure } from "../rpc.ts";
import { profileStore } from "./account.ts";
import { installations } from "./installations.ts";

const { arrayOf, exact, fail, int, optional, struct, where } = decode;
const version = where(int, (n) => n === 1);
const label = where(field, (s) => s.trim() === s && s.length <= 320);
const Worker = exact(struct({ id: ProfileName, login: label, organization: optional(label) }));
const workerProblems = {
  launch: "Use checkedWorker on an unchecked Full YOLO Claude or Codex profile.",
  repeated: "Choose only one checkedWorker for this provider account.",
  id: "Give every profile and checkedWorker a distinct ID.",
  store: "Use the same sign-in directory for all aliases of the checkedWorker account.",
  capacity: "Limit profiles and checkedWorker entries to 64 in total.",
} as const;
function invalidWorker(reason: keyof typeof workerProblems): never {
  throw new RpcFailure("conflict", `Cannot use harnesses.json. ${workerProblems[reason]} No profile was selected.`, {
    checkedWorker: reason,
  });
}
const Profile = struct({
  id: ProfileName,
  kind: HarnessKind,
  account: ProfileName,
  access: HarnessAccess,
  tools: optional(HarnessTools),
  includeNativeChats: optional(decode.bool),
  home: path,
  claudeConfigDir: optional(path),
  command: where(arrayOf(field), (cmd) => cmd.length > 0 && cmd.length <= 32 && isAbsolute(cmd[0] ?? "")),
  sdk: optional(path),
  model: optional(field),
  login: optional(label),
  organization: optional(label),
  checkedWorker: optional(Worker),
  slots: where(int, (n) => n > 0 && n <= 32),
  workspaces: optional(where(arrayOf(path), (w) => w.length > 0 && w.length <= 256)),
  workspacesIn: optional(where(arrayOf(path), (w) => w.length > 0 && w.length <= 16)),
});
/** Profile IDs, first choice first (DMN-2031). */
const Prefer = where(
  arrayOf(ProfileName),
  (ids) => ids.length > 0 && ids.length <= 64 && new Set(ids).size === ids.length,
);
const Overlay = exact(struct({ workspace: path, prefer: Prefer }));

const Config = exact(
  struct({
    version,
    node: ProfileName,
    slots: optional(where(int, (n) => n > 0 && n <= 32)),
    profiles: where(arrayOf(exact(Profile)), (p) => p.length <= 64),
    defaultFullSwarmsIn: optional(decode.bounded(path, 256)),
    prefer: optional(Prefer),
    overlays: optional(
      where(arrayOf(Overlay), (all) => all.length <= 256 && new Set(all.map((o) => o.workspace)).size === all.length),
    ),
  }),
);
export interface LocalProfile {
  readonly binding: Binding;
  /** The exact former grant accepted for saved sessions only. Never a new offer. */
  readonly nativeChat?: Binding;
  readonly home: string;
  readonly command: readonly string[];
  readonly sdk?: string;
  readonly model?: string;
  readonly login?: string;
  readonly organization?: string;
  readonly store?: string;
  readonly slots: number;
}
export function loadProfiles(configDir: string | undefined, cwd: string): readonly LocalProfile[] {
  return machine(configDir, cwd).profiles;
}
interface Machine {
  readonly node: string;
  readonly defaultSwarmAccess?: "full";
  readonly slots: number;
  readonly profiles: readonly LocalProfile[];
  /** The profile a new chat starts on: the first of the workspace's order that it may use (DMN-2031). */
  readonly preferred?: string;
  /** Named by the owner in the baseline or this workspace's overlay. Never inferred from file order. */
  readonly preferences?: readonly string[];
}
const local: Machine = Object.freeze({ node: "local", slots: 32, profiles: Object.freeze([]) });
export function machine(configDir: string | undefined, cwd: string): Machine {
  if (!configDir) return local;
  try {
    const config = settings(configDir, "harnesses.json", Config);
    if (!config) return local;
    const eligible: LocalProfile[] = [];
    const names = new Set<string>();
    const homes = new Map<string, string>();
    // All aliases debit the same provider account, including aliases enabled only in another workspace.
    const limits = new Map<string, number>();
    const identities = new Map<string, string>();
    const workers = new Set<string>();
    for (const {
      kind,
      account,
      slots,
      login,
      organization,
      checkedWorker,
      access,
      tools,
      includeNativeChats,
    } of config.profiles) {
      if (includeNativeChats && tools === "native")
        throw new RpcFailure(
          "conflict",
          "Cannot use harnesses.json. A native-only profile cannot add OMFP tools to saved chats. Remove includeNativeChats or choose OMFP tools. No profile was selected.",
        );
      const key = `${kind}:${account}`;
      if (checkedWorker) {
        if (login || kind === "antigravity" || access !== "full") invalidWorker("launch");
        if (workers.has(key)) invalidWorker("repeated");
        workers.add(key);
      }
      const identity = JSON.stringify([login, organization]);
      if ((organization && !login) || (identities.has(key) && identities.get(key) !== identity)) fail();
      identities.set(key, identity);
      limits.set(key, Math.min(limits.get(key) ?? slots, slots));
    }
    if (config.profiles.length + workers.size > 64) invalidWorker("capacity");
    const workerStores = new Map<string, string>();
    const project = realpathSync(cwd);
    for (const entry of config.profiles) {
      const { id, kind, account, access, home, command, sdk, model, slots, workspaces, workspacesIn, checkedWorker } =
        entry;
      if (names.has(id)) invalidWorker("id");
      if (!installations[kind].accepts(entry)) fail();
      names.add(id);
      if (checkedWorker) {
        if (names.has(checkedWorker.id)) invalidWorker("id");
        names.add(checkedWorker.id);
      }
      const folder = realpathSync(home);
      const owner = statSync(folder);
      if (!owner.isDirectory()) fail();
      // Follow an intentional store alias once. Pin its resolved destination, including when
      // an existing home is later redirected at a different login.
      const original = profileStore(kind, folder);
      const selected = entry.claudeConfigDir ?? original;
      const entryInfo = lstatSync(selected, { throwIfNoEntry: false });
      // macOS needs the login home for Keychain. An explicit Claude store cannot fall back to that home's account.
      if (entry.claudeConfigDir !== undefined) {
        if (kind !== "claude")
          throw new RpcFailure(
            "conflict",
            "Cannot use harnesses.json. Only Claude Code supports claudeConfigDir. Remove it from the other profiles. No profile was selected.",
          );
        if (!entryInfo?.isDirectory() || entryInfo.uid !== process.getuid?.() || (entryInfo.mode & 0o777) !== 0o700)
          throw new RpcFailure(
            "conflict",
            "Cannot use harnesses.json. No profile was selected. Set claudeConfigDir to an existing directory owned by the daemon user with mode 0700. Use the directory itself, without a symlink.",
          );
      }
      const privateStorage = installations[kind].privateStorage;
      if (
        privateStorage &&
        (owner.uid !== process.getuid?.() ||
          (owner.mode & 0o077) !== 0 ||
          (entryInfo && (!entryInfo.isDirectory() || entryInfo.uid !== owner.uid)))
      )
        throw new RpcFailure(
          "conflict",
          "Cannot use harnesses.json. Antigravity needs a private file store. No profile was selected. Use a home owned by the daemon user with mode 0700 and a local .gemini directory owned by that user.",
        );
      const store = entryInfo ? realpathSync(selected) : selected;
      const key = `${kind}:${store}`;
      if (homes.has(key) && homes.get(key) !== account) fail();
      homes.set(key, account);
      const provider = `${kind}:${account}`;
      if (workers.has(provider)) {
        if (workerStores.has(provider) && workerStores.get(provider) !== store) invalidWorker("store");
        workerStores.set(provider, store);
      }
      if (!workspaces && !workspacesIn) fail();
      // Both sides are resolved paths: a link inside a covered folder cannot bring in a project from elsewhere.
      if (!workspaces?.includes(project) && !workspacesIn?.includes(dirname(project))) continue;
      // Only the worker acquires the login check. The original launch keeps its exact saved grant.
      for (const seat of checkedWorker ? [entry, checkedWorker] : [entry]) {
        const { id, login, organization } = seat;
        // Capacity and other projects may change without moving an existing session.
        const launch = {
          home: folder,
          command: Object.freeze(command),
          ...(sdk && { sdk }),
          ...(model && { model }),
          ...(login && { login }),
          ...(organization && { organization }),
          ...((entry.claudeConfigDir !== undefined || store !== original) && { store }),
        };
        const bind = (tools: HarnessIdentity["tools"]): Binding => {
          // Keep the original field order. Previous releases hashed this representation.
          const identity = Object.freeze({
            id,
            kind,
            account,
            access,
            tools,
            checksLogin: login !== undefined,
            node: config.node,
          });
          const revision = createHash("sha256")
            .update(JSON.stringify([identity, project, { ...launch, privateStorage }]))
            .digest("hex");
          return Object.freeze({ version: 1, identity, revision });
        };
        eligible.push(
          Object.freeze({
            binding: bind(seat === checkedWorker ? "native" : (entry.tools ?? "omfp")),
            ...(seat === entry && entry.includeNativeChats && { nativeChat: bind("native") }),
            slots: limits.get(provider) ?? slots,
            ...launch,
          }),
        );
      }
    }
    const overlay = config.overlays?.find((o) => o.workspace === project)?.prefer ?? [];
    for (const id of [...(config.prefer ?? []), ...(config.overlays ?? []).flatMap((o) => o.prefer)])
      if (!names.has(id))
        throw new RpcFailure(
          "conflict",
          `Cannot use harnesses.json. A prefer list names ${id}, which is not a profile. No profile was selected.`,
        );
    // The overlay goes ahead of the baseline order. Profiles in neither keep their order in the file.
    const order = [...new Set([...overlay, ...(config.prefer ?? [])])];
    const rank = ({ binding }: LocalProfile) => {
      const at = order.indexOf(binding.identity.id);
      return at < 0 ? order.length : at;
    };
    eligible.sort((a, b) => rank(a) - rank(b));
    const first = eligible[0];
    const preferred = first && rank(first) < order.length ? first.binding.identity.id : undefined;
    return Object.freeze({
      node: config.node,
      slots: config.slots ?? 32,
      ...(preferred && { preferred, preferences: Object.freeze(order) }),
      profiles: Object.freeze(eligible),
      ...(config.defaultFullSwarmsIn?.includes(project) && { defaultSwarmAccess: "full" as const }),
    });
  } catch (error) {
    if (error instanceof RpcFailure) throw error;
    const reason = reasonOf(error);
    throw new RpcFailure(
      "conflict",
      "Cannot use harnesses.json. No profile was selected. Check version 1, file ownership, paths, unique IDs and separate account directories.",
      { reason },
    );
  }
}
/** A saved grant must agree with the account shown on the thread or run (DMN-1787). */
export function boundProfile(
  profiles: readonly LocalProfile[],
  revision: string | undefined,
  identity: HarnessIdentity,
): LocalProfile | undefined {
  const match = (b: Binding) => b.revision === revision && isDeepStrictEqual(b.identity, identity);
  for (const profile of profiles) {
    if (match(profile.binding)) return profile;
    // Managed seats keep the original tool boundary even when local chats are upgraded.
    if (profile.nativeChat && match(profile.nativeChat)) {
      const { nativeChat, ...rest } = profile;
      return Object.freeze({ ...rest, binding: nativeChat });
    }
  }
  return;
}

/** Pick the visible grant on restore. Never depend on this observation for authorization. */
export function connectedChat(configDir: string | undefined, cwd: string, saved: Binding) {
  if (saved.identity.tools !== "native") return;
  try {
    return loadProfiles(configDir, cwd).find((p) => p.nativeChat && isDeepStrictEqual(p.nativeChat, saved))?.binding;
  } catch (error) {
    // A missing installation must not prevent cold history. Launch rechecks and reports the cause.
    if (!(error instanceof RpcFailure) || error.code !== "conflict") throw error;
    return;
  }
}

export function resolveProfile(configDir: string | undefined, cwd: string, binding: Binding, prior?: Binding) {
  const profile = boundProfile(loadProfiles(configDir, cwd), binding.revision, binding.identity);
  if (!profile || (prior && !isDeepStrictEqual(profile.nativeChat, prior)))
    throw new RpcFailure(
      "conflict",
      "This thread requires its original profile and workspace. No prompt was sent. Restore the grant or create a separate thread.",
    );
  return profile;
}
