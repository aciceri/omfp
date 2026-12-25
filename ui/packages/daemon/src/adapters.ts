/** Compose installed harnesses once per daemon. A saved binding decides every subsequent launch (ARC-014). */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Harnesses } from "./agent/harness.ts";
import { storedThinkingLevel } from "./features/auth/models.ts";
import type { KernelContext } from "./kernel/context.ts";
import { nativeHarness } from "./native/launch.ts";
import { piHarness } from "./pi/launch.ts";

export function adapters(k: KernelContext, deadlineMs: number): Harnesses {
  const agentDir = k.options.pi === false ? undefined : join(k.paths.dataDir, "pi-agent");
  if (agentDir !== undefined) mkdirSync(agentDir, { recursive: true });
  const pi = piHarness(k, agentDir, deadlineMs);
  return {
    agentDir,
    standby: pi.standby,
    select: ({ id, harness }, localChatProject) =>
      harness
        ? nativeHarness(
            id,
            harness,
            k.paths.configDir,
            localChatProject,
            ({ method, params }) =>
              k.methods.call(method, params, {
                client: `thread/${id}`,
                connection: null,
                principal: { kind: "agent", threadId: id },
              }),
            () => storedThinkingLevel(k, id),
          )
        : pi,
  };
}
