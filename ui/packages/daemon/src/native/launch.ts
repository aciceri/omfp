/** A native thread owns a single profile for its lifetime (DMN-1735). No shared standby or model lookup. */

import type { Binding } from "../agent/binding.ts";
import type { Harness } from "../agent/harness.ts";
import { offer } from "../agent/offer.ts";
import { Queue } from "../agent/operations.ts";
import type { InvokePalette } from "../agent/palette.ts";
import type { AgentScope } from "../contracts.ts";
import type { WorkerLease } from "../peer/enrollment.ts";
import { ToolAccess } from "./access.ts";
import { installations } from "./installations.ts";
import { createJournal, openJournal } from "./journal.ts";
import { resolveProfile } from "./profiles.ts";

export interface NativeInit extends AgentScope {
  readonly binding: Binding;
  readonly project: string;
  readonly worker?: WorkerLease;
  readonly configDir: string | undefined;
}

export function nativeHarness(
  threadId: string,
  binding: Binding,
  configDir: string | undefined,
  invokePalette: InvokePalette,
): Harness<NativeInit> {
  const owner = (sessionDir: string) => ({ threadId, sessionDir, revision: binding.revision });
  return {
    entry: new URL("../hosts/native.ts", import.meta.url),
    initial: offer(
      Object.values(Queue).map((operation) => operation.name),
      installations[binding.identity.kind].steer,
    ),
    ...(binding.identity.tools === "omfp" && { tools: new ToolAccess(binding, configDir, invokePalette) }),
    create: (dir) => createJournal(owner(dir)),
    async history(dir) {
      using journal = openJournal(owner(dir));
      return journal.history();
    },
    prepare: () => (scope, thread) => {
      const project = thread.workspace.path;
      resolveProfile(configDir, project, binding);
      const worker = thread.permit?.worker;
      return { ...scope, configDir, binding, project, ...(worker && { worker }) };
    },
  };
}
