/** Local, per-origin camera and microphone decisions for desktop web guests (UI-1708). */
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";

export type MediaDevice = "microphone" | "camera";

/** Do not prompt for opaque origins, insecure remote sites, or embedded frames. */
export function mediaOrigin(requester: string, page: string, mainFrame: boolean): string | undefined {
  const url = URL.parse(requester);
  if (!mainFrame || url === null || URL.parse(page)?.origin !== url.origin) return undefined;
  if (url.protocol === "https:") return url.origin;
  const hostname = url.hostname.replace(/\.$/, "");
  const loopback =
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    (isIPv4(hostname) && hostname.startsWith("127.")) ||
    hostname === "[::1]";
  if (url.protocol === "http:" && loopback) return url.origin;
  return undefined;
}

export function mediaDevices(types: readonly string[] | undefined): MediaDevice[] | undefined {
  if (!types?.length || types.some((type) => type !== "audio" && type !== "video")) return undefined;
  return [...new Set(types.map((type) => (type === "audio" ? "microphone" : "camera") as MediaDevice))];
}

type Rules = Partial<Record<MediaDevice, boolean>>;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The trusted desktop process alone reads and writes this profile file. An invalid rule never grants access. */
export class SiteMediaPermissions {
  readonly #path: string;
  readonly #rules = new Map<string, Rules>();

  constructor(path: string) {
    this.#path = path;
    try {
      const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!record(saved)) return;
      for (const [origin, value] of Object.entries(saved)) {
        if (mediaOrigin(origin, origin, true) !== origin || !record(value)) continue;
        const rules: Rules = {};
        if (typeof value.microphone === "boolean") rules.microphone = value.microphone;
        if (typeof value.camera === "boolean") rules.camera = value.camera;
        this.#rules.set(origin, rules);
      }
    } catch {
      // A missing or unreadable file means nothing is remembered.
    }
  }

  decision(origin: string, devices: readonly MediaDevice[]): boolean | undefined {
    const rules = this.#rules.get(origin);
    if (devices.some((device) => rules?.[device] === false)) return false;
    return devices.length > 0 && devices.every((device) => rules?.[device] === true) ? true : undefined;
  }

  remember(origin: string, devices: readonly MediaDevice[], allowed: boolean): void {
    const updated = new Map(this.#rules);
    const rules: Rules = { ...updated.get(origin) };
    for (const device of devices) rules[device] = allowed;
    updated.set(origin, rules);
    const temp = `${this.#path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, `${JSON.stringify(Object.fromEntries(updated), null, 2)}\n`, { flag: "wx", mode: 0o600 });
      renameSync(temp, this.#path);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    this.#rules.set(origin, rules);
  }
}
