/** A native thread owns a single profile for its lifetime (DMN-1735). No shared standby or model lookup. */

import type { Binding } from "../agent/binding.ts";
import type { InvokeCustomization } from "../agent/customizations.ts";
import type { Harness } from "../agent/harness.ts";
import type { StoredModelChoice } from "../agent/model-choice.ts";
import { offer } from "../agent/offer.ts";
import { Models, Queue } from "../agent/operations.ts";
import type { AgentScope } from "../contracts.ts";
import type { WorkerLease } from "../peer/enrollment.ts";
import { ToolAccess } from "./access.ts";
import { installations } from "./installations.ts";
import { createJournal, openJournal } from "./journal.ts";
import { connectedChat, resolveProfile } from "./profiles.ts";

export interface NativeInit extends AgentScope {
  readonly binding: Binding;
  readonly prior?: Binding;
  readonly project: string;
  readonly worker?: WorkerLease;
  readonly configDir: string | undefined;
  readonly model?: string;
  readonly thinkingLevel?: string;
}

export function nativeHarness(
  threadId: string,
  saved: Binding,
  configDir: string | undefined,
  localChatProject: string | undefined,
  invokeCustomization: InvokeCustomization,
  storedChoice?: () => StoredModelChoice | null,
): Harness<NativeInit> {
  const connected = localChatProject === undefined ? undefined : connectedChat(configDir, localChatProject, saved);
  const binding = connected ?? saved;
  const prior = connected && saved;
  const owner = (sessionDir: string) => ({ threadId, sessionDir, revision: saved.revision });
  return {
    identity: binding.identity,
    entry: new URL("../hosts/native.ts", import.meta.url),
    initial: offer(
      [
        ...Object.values(Queue).map((operation) => operation.name),
        ...Object.values(Models).map((operation) => operation.name),
      ],
      installations[binding.identity.kind].steer,
    ),
    ...(binding.identity.tools === "omfp" && {
      tools: new ToolAccess(binding, configDir, invokeCustomization, prior),
    }),
    create: (dir) => createJournal(owner(dir)),
    async history(dir) {
      using journal = openJournal(owner(dir));
      return journal.history();
    },
    resumeHistory(dir, sessionId) {
      using journal = openJournal(owner(dir));
      return journal.resumeHistory(sessionId);
    },
    prepare: () => (scope, thread) => {
      const project = thread.workspace.path;
      resolveProfile(configDir, project, binding, prior);
      const worker = thread.permit?.worker;
      const { modelId: model, thinkingLevel } = storedChoice?.() ?? {};
      return {
        ...scope,
        configDir,
        binding,
        project,
        ...(prior && { prior }),
        ...(worker && { worker }),
        ...(model && { model }),
        ...(thinkingLevel && { thinkingLevel }),
      };
    },
  };
}
