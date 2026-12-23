/** Native worker for an enrolled profile. The kernel supplies the binding and the workspace (DMN-1735). */
import type { ThreadEvent } from "@omfp/core";
import { Conversation } from "../agent/conversation.ts";
import { readyWithOperations } from "../agent/offer.ts";
import { serve } from "../capability.ts";
import { ThreadNotices } from "../contracts.ts";
import { openClaude } from "../native/claude.ts";
import { openCodex } from "../native/codex.ts";
import { NativeConversation } from "../native/conversation.ts";
import { openJournal } from "../native/journal.ts";
import type { NativeInit } from "../native/launch.ts";
import { profileEnvironment } from "../native/pipe.ts";
import { resolveProfile } from "../native/profiles.ts";
import { RpcFailure } from "../rpc.ts";
import { onDrain, serveHost } from "../supervisor.ts";

serveHost<NativeInit>(async (endpoint, init) => {
  const { configDir, cwd, binding, sessionDir, threadId } = init;
  const authorize = () => resolveProfile(configDir, cwd, binding);
  const profile = authorize();
  const { kind, access, tools } = binding.identity;
  if (tools !== "native")
    throw new RpcFailure(
      "unsupported",
      "This profile requires OMFP tools. No prompt was sent. Check the bridge installation.",
    );

  const journal = openJournal({ threadId, sessionDir, revision: binding.revision });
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
      command: profile.command,
      env: profileEnvironment(kind, profile.home),
      authorize,
      ...(profile.model && { model: profile.model }),
      ...(profile.login && { login: profile.login }),
    };
    const open = () => {
      if (kind === "codex") return openCodex(options, resume, publish);
      if (!profile.sdk)
        throw new RpcFailure(
          "conflict",
          "The Claude profile needs its SDK path. No session was opened. Restore the original configuration.",
        );
      return openClaude({ ...options, sdk: profile.sdk }, resume, publish);
    };
    const session = await open();
    const conversation = new NativeConversation(
      { ...session, run: (input, turn) => journal.run(session.id, () => session.run(input, turn)) },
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
        }
      }
    });
    serve(endpoint, Conversation, conversation);
    const sessionFile = `omfp:thread/${threadId}`;
    publish(
      history ?? {
        kind: "history",
        session: { session_id: session.id, session_file: sessionFile, resumed: false },
        messages: [],
      },
    );
    return readyWithOperations(endpoint, { sessionId: session.id, sessionFile, resumed: resume !== undefined });
  } catch (error) {
    journal[Symbol.dispose]();
    throw error;
  }
});
