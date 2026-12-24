/** Owned configuration, one daemon and one filesystem. The client can select a grant, never supply one (DMN-1733). */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { decode, isObject } from "@omfp/core";
import { HarnessAccess, HarnessIdentity, HarnessKind, HarnessTools, ProfileName } from "@omfp/protocol";
import { RpcFailure } from "../rpc.ts";

const { arrayOf, exact, fail, int, optional, str, struct, where } = decode;
const version = where(int, (n) => n === 1);
const field = where(str, (s) => s.length > 0 && s.length <= 4096 && !s.includes("\0"));
const path = where(field, isAbsolute);
const Profile = struct({
  id: ProfileName,
  kind: HarnessKind,
  account: ProfileName,
  access: HarnessAccess,
  tools: HarnessTools,
  home: path,
  command: where(arrayOf(field), (cmd) => cmd.length > 0 && cmd.length <= 32 && isAbsolute(cmd[0] ?? "")),
  sdk: optional(path),
  model: optional(field),
  login: optional(where(field, (s) => s.trim() === s && s.length <= 320)),
  slots: where(int, (n) => n > 0 && n <= 32),
  workspaces: where(arrayOf(path), (w) => w.length > 0 && w.length <= 256),
});

const Config = exact(
  struct({
    version,
    node: ProfileName,
    slots: optional(where(int, (n) => n > 0 && n <= 32)),
    profiles: where(arrayOf(exact(Profile)), (p) => p.length <= 64),
  }),
);
const Binding = exact(
  struct({ version, identity: exact(HarnessIdentity), revision: where(str, (s) => /^[0-9a-f]{64}$/.test(s)) }),
);
export type Binding = Readonly<{ version: number; identity: HarnessIdentity; revision: string }>;
export function readBinding(serialized: string): Binding {
  try {
    if (serialized.length > 2048) fail();
    const value = Binding(JSON.parse(serialized));
    return value;
  } catch {
    throw new RpcFailure(
      "internal",
      "A saved native thread has an unreadable binding. No agent can resume it. Restore the thread database or open it with a compatible daemon.",
    );
  }
}

const limit = 256 * 1024;
function read(configDir: string) {
  let fd: number;
  try {
    fd = openSync(join(configDir, "harnesses.json"), constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.size > limit ||
      (info.mode & 0o022) !== 0 ||
      (info.uid !== 0 && info.uid !== process.getuid?.())
    )
      fail();
    const bytes = Buffer.alloc(info.size + 1);
    if (readSync(fd, bytes) !== info.size) fail();
    return Config(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, info.size))));
  } finally {
    closeSync(fd);
  }
}

export interface LocalProfile {
  readonly binding: Binding;
  readonly home: string;
  readonly command: readonly string[];
  readonly sdk?: string;
  readonly model?: string;
  readonly login?: string;
  readonly slots: number;
}
export function loadProfiles(configDir: string | undefined, cwd: string): readonly LocalProfile[] {
  return machine(configDir, cwd).profiles;
}
interface Machine {
  readonly node: string;
  readonly slots: number;
  readonly profiles: readonly LocalProfile[];
}
const local: Machine = Object.freeze({ node: "local", slots: 32, profiles: Object.freeze([]) });
export function machine(configDir: string | undefined, cwd: string): Machine {
  if (!configDir) return local;
  try {
    const config = read(configDir);
    if (!config) return local;
    const eligible: LocalProfile[] = [];
    const names = new Set<string>();
    const homes = new Map<string, string>();
    const project = realpathSync(cwd);
    for (const entry of config.profiles) {
      const { id, kind, account, access, tools, home, command, sdk, model, login, slots, workspaces } = entry;
      if (names.has(id) || (kind === "claude" ? sdk === undefined || command.length !== 1 : sdk !== undefined)) fail();
      names.add(id);
      const folder = realpathSync(home);
      if (!statSync(folder).isDirectory()) fail();
      const key = `${kind}:${folder}`;
      if (homes.has(key) && homes.get(key) !== account) fail();
      homes.set(key, account);
      if (!workspaces.includes(project)) continue;
      const identity = Object.freeze({
        id,
        kind,
        account,
        access,
        tools,
        checksLogin: login !== undefined,
        node: config.node,
      });
      // Capacity and other projects may change without moving an existing session.
      const launch = {
        home: folder,
        command: Object.freeze(command),
        ...(sdk && { sdk }),
        ...(model && { model }),
        ...(login && { login }),
      };
      const revision = createHash("sha256")
        .update(JSON.stringify([identity, project, launch]))
        .digest("hex");
      const binding = Object.freeze({ version: 1, identity, revision });
      eligible.push(Object.freeze({ binding, slots, ...launch }));
    }
    return Object.freeze({ node: config.node, slots: config.slots ?? 32, profiles: Object.freeze(eligible) });
  } catch (error) {
    const reason =
      isObject(error) && typeof error.code === "string" && /^E[A-Z]{1,16}$/.test(error.code) ? error.code : "invalid";
    throw new RpcFailure(
      "conflict",
      "Cannot use harnesses.json. No profile was selected. Check version 1, file ownership, paths, unique IDs and separate account homes.",
      { reason },
    );
  }
}
export function resolveProfile(configDir: string | undefined, cwd: string, binding: Binding) {
  const profile = loadProfiles(configDir, cwd).find((p) => p.binding.revision === binding.revision);
  if (
    !profile ||
    JSON.stringify(HarnessIdentity(profile.binding.identity)) !== JSON.stringify(HarnessIdentity(binding.identity))
  )
    throw new RpcFailure(
      "conflict",
      "This thread requires its original profile and workspace. No prompt was sent. Restore the grant or create a separate thread.",
    );
  return profile;
}
