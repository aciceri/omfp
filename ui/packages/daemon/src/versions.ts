/** Package metadata for the hello and telemetry. Missing Pi is a supported installation (DMN-1764). */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TelemetryVersions } from "./telemetry/sdk.ts";

/** A missing optional installation is distinct from a broken manifest or a loader failure (DMN-1764). */
export function hasPi(): boolean {
  try {
    import.meta.resolve("@earendil-works/pi-coding-agent");
    import.meta.resolve("@earendil-works/pi-ai");
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ERR_MODULE_NOT_FOUND") return false;
    throw error;
  }
}

/** The versions shared by the protocol and all telemetry providers. */
export async function daemonVersions(pi = hasPi()): Promise<TelemetryVersions> {
  const [daemonVersion, piVersion] = await Promise.all([
    // The workspace version (ui/package.json, ENV-071), not the daemon package's own.
    manifest(new URL("../../../package.json", import.meta.url)).then(({ version }) => version),
    pi ? installedVersion("@earendil-works/pi-coding-agent") : "unavailable",
  ]);
  return { daemonVersion, piVersion };
}

/** The `name` and `version` of a `package.json`. */
async function manifest(file: URL | string): Promise<{ name: unknown; version: string }> {
  const value: unknown = await Bun.file(file).json();
  const { name, version } = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  if (typeof version !== "string") throw new Error(`${String(file)} has no version`);
  return { name, version };
}

/** The version of the installed package `name`: its `package.json` is the nearest one above its entry point. */
async function installedVersion(name: string): Promise<string> {
  let dir = dirname(fileURLToPath(import.meta.resolve(name)));
  for (;;) {
    const file = join(dir, "package.json");
    if (existsSync(file)) {
      const found = await manifest(file).catch(() => undefined);
      if (found?.name === name) return found.version;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`no package.json of ${name}`);
    dir = parent;
  }
}
