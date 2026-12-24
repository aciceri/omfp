/** Native worker for an enrolled profile. The kernel supplies the binding and the workspace (DMN-1735). */
import type { ThreadEvent } from "@omfp/core";
import type { HarnessIdentity } from "@omfp/protocol";
import { Conversation } from "../agent/conversation.ts";
import { readyWithOperations } from "../agent/offer.ts";
import { Queue } from "../agent/operations.ts";
import { serve } from "../capability.ts";
import { ThreadNotices } from "../contracts.ts";
import { profileEnvironment } from "../native/account.ts";
import { openClaude } from "../native/claude.ts";
import { openCodex } from "../native/codex.ts";
import { NativeConversation, type Session } from "../native/conversation.ts";
import { openJournal } from "../native/journal.ts";
import type { NativeInit } from "../native/launch.ts";
import type { Exit } from "../native/pipe.ts";
import { connectBridge } from "../native/port.ts";
import { resolveProfile } from "../native/profiles.ts";
import { workerGrant } from "../peer/enrollment.ts";
import { RpcFailure } from "../rpc.ts";
import { onDrain, serveHost } from "../supervisor.ts";

serveHost<NativeInit>(async (endpoint, init) => {
  const { configDir, cwd, binding, sessionDir, threadId } = init;
  const authorize = () => {
    const profile = resolveProfile(configDir, init.project, binding);
    const lease = init.worker;
    if (lease && (Date.now() >= lease.until || !workerGrant(configDir, init.project, binding.revision, lease)))
      throw new RpcFailure(
        "conflict",
        "The peer's permission expired or changed. No prompt was sent. Check the original assignment before starting another.",
      );
    return profile;
  };
  const profile = authorize();
  const { kind, access, tools } = binding.identity;
  const journal = openJournal({ threadId, sessionDir, revision: binding.revision });
  const bridge = tools === "omfp" ? connectBridge(endpoint) : undefined;
  const publish = (event: ThreadEvent) => {
    journal.note(event);
    endpoint.notify(ThreadNotices.event, event);
  };
  try {
    const resume = journal.resume();
    const history = journal.history();
    const options = {
      cwd,
      access,
      ...(bridge && { bridge: bridge.config }),
      command: profile.command,
      env: profileEnvironment(kind, profile),
      authorize,
      ...(profile.model && { model: profile.model }),
      ...(profile.login && { login: profile.login }),
      ...(profile.organization && { organization: profile.organization }),
    };
    type Open = () => Promise<Session & { readonly id: string; close(): Promise<void | Exit> }>;
    const open = {
      codex: () => openCodex(options, resume, publish),
      claude: () => {
        if (!profile.sdk)
          throw new RpcFailure(
            "conflict",
            "The Claude profile needs its SDK path. No session was opened. Restore the original configuration.",
          );
        return openClaude({ ...options, sdk: profile.sdk }, resume, publish);
      },
    } satisfies Record<HarnessIdentity["kind"], Open>;
    const session = await open[kind]();
    try {
      await bridge?.ready();
    } catch (error) {
      await session.close();
      throw error;
    }
    const conversation = new NativeConversation(
      {
        ...session,
        run: (input, turn) =>
          journal.run(session.id, async () => {
            const leave = bridge?.enter(turn.signal);
            try {
              await session.run(input, turn);
            } finally {
              leave?.();
            }
          }),
      },
      publish,
    );
    onDrain(endpoint, async () => {
      try {
        await conversation.stop(null);
      } finally {
        try {
          await session.close();
        } finally {
          journal[Symbol.dispose]();
          await bridge?.close();
        }
      }
    });
    serve(endpoint, Conversation, conversation);
    serve(endpoint, Queue, conversation.queue);
    const sessionFile = `omfp:thread/${threadId}`;
    publish(
      history ?? {
        kind: "history",
        session: { session_id: session.id, session_file: sessionFile, resumed: false },
        messages: [],
      },
    );
    return readyWithOperations(
      endpoint,
      { sessionId: session.id, sessionFile, resumed: resume !== undefined },
      "steer" in session && typeof session.steer === "function",
    );
  } catch (error) {
    journal[Symbol.dispose]();
    await bridge?.close();
    throw error;
  }
});
