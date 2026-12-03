/**
 * Telemetry from the user's init file (DMN-1260, DMN-1261): the `telemetry` declarations of the user host, merged in
 * order, become the effective configuration of the kernel's `TelemetryHub` — applied in the kernel and handed to every
 * host — at each change of the user host's declarations (its first load, `workspaces.reload_init`). While the user
 * host is down (restarting after a crash), the last configuration stays. Unlike the other settings it never reaches
 * the windows (`settings.get`): its headers may hold credentials.
 */

import type { KernelContext } from "../kernel/context.ts";
import { EMPTY_REGISTRY } from "../kernel/workspaces.ts";
import { telemetryConfig } from "../telemetry/config.ts";
import { type DeclaredSettings, mergeSettings } from "../workspace/settings.ts";

export function install(k: KernelContext): void {
  k.user.onChange((registry) => {
    // The empty registry of a host that went away is no declaration.
    if (registry === EMPTY_REGISTRY) return;
    const declared = registry.settings.reduce<DeclaredSettings>(
      (all, { declared }) => mergeSettings(all, declared),
      {},
    );
    void k.telemetry.set(telemetryConfig(declared.telemetry));
  });
}
