/** Native worker for an enrolled profile. The kernel supplies the binding and the workspace (DMN-1735). */
import type { ThreadEvent } from "@omfp/core";
import type { HarnessIdentity } from "@omfp/protocol";
import { Conversation } from "../agent/conversation.ts";
import { readyWithOperations } from "../agent/offer.ts";
import { Models, Queue } from "../agent/operations.ts";
import { asking, serve } from "../capability.ts";
import { ThreadDelivery, ThreadNotices } from "../contracts.ts";
import { profileEnvironment } from "../native/account.ts";
import { openAntigravity } from "../native/antigravity.ts";
import { openClaude } from "../native/claude.ts";
import { openCodex } from "../native/codex.ts";
import { NativeConversation, type Session } from "../native/conversation.ts";
import { openJournal } from "../native/journal.ts";
import type { NativeInit } from "../native/launch.ts";
import { connectBridge } from "../native/port.ts";
import { resolveProfile } from "../native/profiles.ts";
import { NativeResources } from "../native/resources.ts";
import { workerGrant } from "../peer/enrollment.ts";
import { CLOSED, RpcFailure } from "../rpc.ts";
import { onDrain, serveHost } from "../supervisor.ts";

serveHost<NativeInit>(async (endpoint, init) => {
  const { configDir, cwd, binding, sessionDir, threadId } = init;
  const authorize = () => {
    const profile = resolveProfile(configDir, init.project, binding, init.prior);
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
  const resources = new NativeResources();
  try {
    const journal = openJournal({ threadId, sessionDir, revision: (init.prior ?? binding).revision });
    resources.defer("journal", () => journal[Symbol.dispose]());
    const kernel = asking(ThreadDelivery, (method, params) => endpoint.call(method, params));
    let pending = 0;
    const publish = (event: ThreadEvent) => {
      journal.note(event);
      if (!endpoint.canCall) return;
      endpoint.notify(ThreadNotices.event, event);
      ++pending;
    };
    const resume = journal.resume();
    // ACP replaces its connection every turn. Its adapter owns a fresh helper on each pipe.
    const bridge = tools === "omfp" && kind !== "antigravity" ? connectBridge(endpoint) : undefined;
    if (bridge) resources.defer("bridge", () => bridge.close());
    const options = {
      cwd,
      access,
      ...(bridge && { bridge: bridge.config }),
      command: profile.command,
      env: { ...profileEnvironment(kind, profile), OMFP_THREAD_ID: threadId },
      // Give the kernel a turn before a burst can bury replies to its heartbeat. There is no
      // per-turn budget. The worker remains able to handle stop and ping while waiting (DMN-2119).
      waitForDelivery() {
        if (pending < 128 || !endpoint.canCall) return;
        pending = 0;
        return kernel.delivered(null).then(
          () => {},
          (error: unknown) => {
            // Drain can retire an in-flight acknowledgement. The journal still needs the terminal receipt.
            if (endpoint.canCall || !(error instanceof RpcFailure) || error.code !== CLOSED) throw error;
          },
        );
      },
      authorize,
      // The chat's own choice goes ahead of the profile's.
      ...((init.model ?? profile.model) && { model: init.model ?? profile.model }),
      ...(init.thinkingLevel && { thinkingLevel: init.thinkingLevel }),
      ...(profile.login && { login: profile.login }),
      ...(profile.organization && { organization: profile.organization }),
    };
    type Open = () => Promise<Session & { readonly id: string; close(): Promise<unknown> }>;
    const open = {
      antigravity: () =>
        openAntigravity(
          {
            ...options,
            ...(tools === "omfp" && { openTools: (accept: () => void) => connectBridge(endpoint, accept) }),
          },
          resume,
          publish,
        ),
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
    resources.defer("session", () => session.close());
    await bridge?.ready();
    const conversation = new NativeConversation(session, publish, (signal, send) =>
      journal.run(session.id, async () => {
        const leave = bridge?.enter(signal);
        try {
          await send();
        } finally {
          leave?.();
        }
      }),
    );
    resources.defer("turn", () => conversation.stop(null));
    serve(endpoint, Conversation, conversation);
    serve(endpoint, Queue, conversation.queue);
    if (session.choices !== undefined) {
      const { list, current, setModel, thinking } = session.choices;
      serve(
        endpoint,
        { list: Models.list, current: Models.current },
        { list: () => ({ models: [...list()] }), current },
      );
      if (setModel) serve(endpoint, { set: Models.set }, { set: async (choice) => await setModel(choice) });
      if (thinking)
        serve(
          endpoint,
          { levels: Models.levels, setThinking: Models.setThinking },
          {
            levels: () => ({ levels: [...thinking.levels()] }),
            setThinking: async ({ level }) => await thinking.set(level),
          },
        );
    }
    const sessionFile = `omfp:thread/${threadId}`;
    // The kernel reads the owned journal on resume. Only session identity crosses this port (DMN-2116).
    publish({
      kind: "history",
      session: { session_id: session.id, session_file: sessionFile, resumed: resume !== undefined },
      messages: [],
    });
    const ready = readyWithOperations(
      endpoint,
      { sessionId: session.id, sessionFile, resumed: resume !== undefined },
      "steer" in session && typeof session.steer === "function",
    );
    onDrain(endpoint, resources.close);
    return ready;
  } catch (error) {
    return resources.failed(error);
  }
});
