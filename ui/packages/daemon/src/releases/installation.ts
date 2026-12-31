/**
 * The installation's own word on where it belongs (D-43): `installation.json` in the config folder names the trunk its
 * daemon follows, how long a release that is on no trunk may run, and the command a service manager starts on each
 * host. The file is foreign text. It is read whole into frozen values or answered as a problem a person can act on,
 * and it never stops a daemon (DMN-2133). Keys this does not read belong to other readers and are left alone.
 *
 * A trunk's address may hold a password. It is handed to git as it is and shown to nobody: {@link shown} is the form
 * for every message, log line and reply.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const MANIFEST = "installation.json";
/** More than a manifest needs. A larger file is not read. */
const MAX_BYTES = 65_536;
const MAX_ADDRESS = 2_048;
const MAX_REF = 255;
const DEFAULT_TRIAL_HOURS = 4;
const MAX_TRIAL_HOURS = 168;

/** Where the trunk is: a repository git fetches without asking anybody, and a branch of it. */
export interface Trunk {
  readonly url: string;
  readonly ref: string;
}

export interface Manifest {
  readonly trunk: Trunk;
  /** How long a release that is on no trunk may run. */
  readonly trialHours: number;
  /** Short host name to the `omfp` command the service manager starts there. */
  readonly installed: Readonly<Record<string, string>>;
}

export type ManifestRead =
  | { readonly kind: "absent" }
  | { readonly kind: "manifest"; readonly manifest: Manifest }
  | { readonly kind: "problem"; readonly problem: string };

const problem = (what: string): ManifestRead =>
  Object.freeze({ kind: "problem", problem: `${MANIFEST} is not followed: ${what}.` });

/** A value as a message may repeat it: short, and quoted so that its edges show. */
const quoted = (value: unknown): string => {
  const text = typeof value === "string" ? JSON.stringify(value) : String(JSON.stringify(value));
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
};

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what an address must not hold.
const UNPRINTABLE = /[\u0000-\u0020\u007f]/;

/**
 * Whether git may fetch `url` for a daemon: over a transport that proves who answers (`https`, `ssh`, also written
 * `user@host:path`) or from this machine's own files. `http` and `git` prove nothing about the code they serve, and
 * `ext::` runs a command.
 */
function fetchable(url: string): boolean {
  if (url.length === 0 || url.length > MAX_ADDRESS || UNPRINTABLE.test(url) || url.startsWith("-")) return false;
  if (/^(https|ssh):\/\/[^/]/.test(url)) return true;
  if (/^file:\/\/\//.test(url) || url.startsWith("/")) return true;
  // The scp-like form of ssh: a host, a colon, a path, and no scheme.
  return /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^:]/.test(url) && !url.includes("::");
}

/** Whether `ref` is a plain branch name: what `refs/heads/<ref>` may hold, and nothing a refspec reads otherwise. */
function branch(ref: string): boolean {
  if (ref.length === 0 || ref.length > MAX_REF || ref.includes("..")) return false;
  return ref
    .split("/")
    .every((part) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(part) && !part.endsWith(".lock") && !part.endsWith("."));
}

const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** The manifest `text` holds, or why it holds none. Never throws. */
export function parseManifest(text: string): ManifestRead {
  if (text.length > MAX_BYTES) return problem(`it is larger than ${MAX_BYTES} characters`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The parser's own words may quote the file, and the file may hold a password.
    return problem("it is not valid JSON");
  }
  const value = record(parsed);
  if (value === undefined) return problem("it must be a JSON object");
  if (value.version !== 1) return problem(`"version" must be 1 and is ${quoted(value.version)}`);

  const trunk = record(value.trunk);
  if (trunk === undefined) return problem(`"trunk" must be an object with "url" and "ref"`);
  const { url, ref } = trunk;
  if (typeof url !== "string" || !fetchable(url)) {
    return problem(
      `"trunk.url" must be an https:// or ssh:// address, user@host:path, or an absolute path, without spaces`,
    );
  }
  if (typeof ref !== "string" || !branch(ref))
    return problem(`"trunk.ref" must be a branch name and is ${quoted(ref)}`);

  const hours = value.trialHours === undefined ? DEFAULT_TRIAL_HOURS : value.trialHours;
  if (typeof hours !== "number" || !Number.isFinite(hours) || hours < 0 || hours > MAX_TRIAL_HOURS) {
    return problem(`"trialHours" must be a number from 0 to ${MAX_TRIAL_HOURS} and is ${quoted(value.trialHours)}`);
  }

  const installed: Record<string, string> = {};
  if (value.installed !== undefined) {
    const commands = record(value.installed);
    if (commands === undefined) return problem(`"installed" must map host names to commands`);
    for (const [host, command] of Object.entries(commands)) {
      if (!HOST.test(host)) {
        return problem(`"installed" names the host ${quoted(host)}, which is no short lower-case host name`);
      }
      const path = typeof command === "string" && command.length <= MAX_ADDRESS && !UNPRINTABLE.test(command);
      if (!path || !(command.startsWith("/") || command.startsWith("~/"))) {
        return problem(`"installed.${host}" must be an absolute path or start with ~/, without spaces`);
      }
      installed[host] = command;
    }
  }

  return Object.freeze({
    kind: "manifest",
    manifest: Object.freeze({
      trunk: Object.freeze({ url, ref }),
      trialHours: hours,
      installed: Object.freeze(installed),
    }),
  });
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** What the config folder says of this installation; `absent` without a folder or a file. Never throws. */
export function readManifest(configDir: string | undefined): ManifestRead {
  if (configDir === undefined) return { kind: "absent" };
  let text: string;
  try {
    text = readFileSync(join(configDir, MANIFEST), "utf8");
  } catch (error) {
    if (missing(error)) return { kind: "absent" };
    const code = error instanceof Error && "code" in error ? String(error.code) : "an error";
    return problem(`it cannot be read (${code})`);
  }
  return parseManifest(text);
}

/** The short name a manifest knows a host by: lower case, up to the first dot. */
export function shortHost(hostname: string): string {
  return (hostname.split(".")[0] ?? "").toLowerCase();
}

/** The command the manifest names for `hostname`, with `~/` as `home`; `undefined` when it names none. */
export function installedFor(manifest: Manifest, hostname: string, home = homedir()): string | undefined {
  const host = shortHost(hostname);
  const command = Object.hasOwn(manifest.installed, host) ? manifest.installed[host] : undefined;
  if (command === undefined) return undefined;
  return command.startsWith("~/") ? join(home, command.slice(2)) : command;
}

/** A trunk's address as it may be shown: without the name and password an `https://` or `ssh://` address may hold. */
export function shown(url: string): string {
  return url.replace(/^([a-z]+:\/\/)[^/@]*@/, "$1");
}

/**
 * Whether a daemon is the installation's own (DMN-2137): the one on the default data directory, or the one whose
 * service's unit named it the installed command. A daemon that a person or an agent starts beside it, to try
 * something, is neither, and follows nothing.
 */
export function ownDaemon(dataDir: string, defaultDataDir: string, installed: string | undefined): boolean {
  return installed !== undefined || resolve(dataDir) === resolve(defaultDataDir);
}
