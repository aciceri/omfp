/**
 * Live voice (DMN-100..DMN-105, DMN-114, DMN-118, PRT-050..PRT-053, DMN-946..DMN-948): `thread.live_connect` relays a
 * window's WebRTC offer to the realtime endpoint (Codex with omfp's `openai-codex` login, or `OMFP_LIVE_ENDPOINT`) and
 * answers its SDP answer with the context the window appends (`live/context.ts`); the daemon then holds the call's
 * sideband (`live/call.ts`). One call per thread, owned by the window that opened it: `thread.live_stop`, the window
 * closing, the thread stopping (`thread.stop`, archive, delete) or the daemon stopping end it; `thread.live_mute` sets
 * its `muted` phase. `thread.live_start` (the daemon's own microphone and speakers) needs native audio this daemon
 * does not have, and is refused.
 */

import { join } from "node:path";
import type { LiveConnected, LiveMuted } from "@omfp/protocol";
import type { KernelContext } from "../kernel/context.ts";
import { Params } from "../kernel/errors.ts";
import { createModelRuntime } from "../pi/models.ts";
import { RpcFailure } from "../rpc.ts";
import { LiveCall, NO_CODEX_LOGIN } from "./live/call.ts";
import { liveIdentity, liveInstructions, windowContext } from "./live/context.ts";
import { environmentEndpoint } from "./live/transport.ts";

/** The voice when the window names none: omp's default. */
const DEFAULT_VOICE = "sol";

export function install(k: KernelContext): void {
  const agentDir = join(k.paths.dataDir, "pi-agent");
  const calls = new Map<string, LiveCall>();
  const codexAccess = async () => {
    const auth = await (await createModelRuntime(agentDir)).getAuth("openai-codex");
    const token = auth?.auth.apiKey;
    if (token === undefined) throw new Error(NO_CODEX_LOGIN);
    return token;
  };

  k.methods.define("thread.live_connect", async (raw, call): Promise<LiveConnected> => {
    const params = new Params("thread.live_connect", raw);
    const thread = k.threads.require(params.string("threadId"));
    const sdpOffer = params.string("sdpOffer");
    const voice = params.optionalString("voice") ?? DEFAULT_VOICE;
    if (sdpOffer.trim() === "") throw params.invalid("`sdpOffer` must not be empty");
    if (call.connection === null) throw new RpcFailure("bad_request", "live voice is opened by a window");
    await thread.hydrate();
    // Checked after the await and taken before the next one, so two concurrent connects never both get the slot.
    const running = calls.get(thread.id);
    if (running !== undefined) {
      throw new RpcFailure("conflict", `a live session is already running on this thread (${running.owner.client})`);
    }
    const workspace = k.workspaces.dto(thread.workspace);
    const about = { workspace: workspace.name, folder: workspace.path, folders: workspace.folders.map((f) => f.name) };
    const live = new LiveCall(
      k,
      thread,
      { client: call.client, connection: call.connection },
      {
        sdpOffer,
        voice,
        instructions: liveInstructions(about, thread.row.title, thread.state),
        endpoint: environmentEndpoint(),
        codexAccess,
        ended: () => {
          if (calls.get(thread.id) === live) calls.delete(thread.id);
        },
      },
    );
    calls.set(thread.id, live);
    let sdpAnswer: string;
    try {
      sdpAnswer = await live.open();
    } catch (error) {
      throw new RpcFailure("omp_error", error instanceof Error ? error.message : String(error));
    }
    return { sdpAnswer, voice, context: windowContext(liveIdentity(about, thread.state)) };
  });
  k.methods.define("thread.live_start", (raw) => {
    k.threads.require(new Params("thread.live_start", raw).string("threadId"));
    throw new RpcFailure(
      "bad_request",
      "live voice on the daemon's own microphone is not available in this daemon: open the thread in a browser window",
    );
  });
  k.methods.define("thread.live_stop", (raw) => {
    const thread = k.threads.require(new Params("thread.live_stop", raw).string("threadId"));
    calls.get(thread.id)?.stop();
    return {};
  });
  k.methods.define("thread.live_mute", (raw): LiveMuted => {
    const params = new Params("thread.live_mute", raw);
    const thread = k.threads.require(params.string("threadId"));
    const muted = params.optionalBoolean("muted");
    if (muted === undefined) throw params.invalid("`muted` must be a boolean");
    const live = calls.get(thread.id);
    if (live === undefined) throw new RpcFailure("conflict", "no live session is active on this thread");
    live.mute(muted);
    return { muted: live.muted };
  });
  k.windows.onClosed((connection) => {
    for (const live of [...calls.values()]) if (live.owner.connection === connection) live.stop();
  });
  // Stopping, archiving or deleting the thread ends its call, whether or not its agent host ever ran.
  k.threads.onStopped((thread) => calls.get(thread.id)?.stop());
  k.onStop(() => {
    for (const live of [...calls.values()]) live.stop();
  });
}
