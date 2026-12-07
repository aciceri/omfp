/**
 * The live voice's window module (`ctx.window.load` of the flavor's `live` part, loaded by every window): this
 * window's {@link LiveClient} over the browser's media, its composer part (the mic buttons and the live panel,
 * `parts.tsx`), its styles, and the commands `:mute` (`live.mute`, UI-183) and `:voice` (`live.voice`, UI-999). With
 * no `live` part none of it exists: no mic, no panel, no error.
 */

import { type InitApi, reportError, reportSuccess, SELECTED_THREAD } from "omfp/sdk";
import { LiveClient } from "./client.ts";
import { browserLiveMedia } from "./media.ts";
import { LIVE_VOICES } from "./names.ts";
import { livePart } from "./parts.tsx";
import { text } from "./strings.ts";
import { LIVE_CSS } from "./styles.ts";

export default function live(omfp: InitApi): () => void {
  const { host } = omfp;
  const client = new LiveClient(host, browserLiveMedia());
  const style = document.createElement("style");
  style.dataset.omfp = "live";
  style.textContent = LIVE_CSS;
  document.head.append(style);
  omfp.composer(livePart(client, host));
  // `:mute`: Space and the Mute button of the live panel (UI-183), for the `:` line, the phone's commands
  // sheet (UI-462) and key bindings (`ctx.keys.bind`).
  omfp.command({
    id: "live.mute",
    title: text.muteCommand,
    description: text.muteDescription,
    aliases: ["mute"],
    enabled: () => client.getSnapshot().local.kind === "running",
    run: () => client.toggleMute(),
  });
  let disposed = false;
  void omfp
    .callUser<{ enabled: boolean }>("live.prewarm.available")
    .then(({ enabled }) => {
      if (!disposed && enabled) registerPrewarm(omfp, client);
    })
    .catch(() => undefined);
  // `:voice` (UI-999): the voice of the next calls, every window's, until the daemon restarts (the `live` part's
  // `voice` option keeps one).
  omfp.command({
    id: "live.voice",
    title: text.voiceCommand,
    aliases: ["voice"],
    args: () => LIVE_VOICES,
    run: ([voice = ""]) => {
      omfp.callUser("live.voice", { voice }).catch((error: unknown) => reportError(host, error));
    },
  });
  return () => {
    disposed = true;
    client.dispose();
    style.remove();
  };
}

function registerPrewarm(omfp: InitApi, client: LiveClient): void {
  const { host } = omfp;
  omfp.command({
    id: "live.prewarm",
    title: text.prewarmCommand,
    description: text.prewarmDescription,
    aliases: ["prewarm-live"],
    enabled: () => {
      const kind = client.getSnapshot().local.kind;
      return (
        kind !== "starting" &&
        kind !== "running" &&
        host.window.get(SELECTED_THREAD) !== undefined &&
        client.support() === "webrtc"
      );
    },
    run: () => {
      const threadId = host.window.get(SELECTED_THREAD);
      if (threadId === undefined) return;
      void client
        .prewarm(threadId)
        .then((prepared) => {
          if (prepared) reportSuccess(host, text.prewarmed);
        })
        .catch((error: unknown) => reportError(host, error));
    },
  });
}
