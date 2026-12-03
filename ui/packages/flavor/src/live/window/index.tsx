/**
 * The live voice's window module (`ctx.window.load` of the flavor's `live` part, loaded by every window): this
 * window's {@link LiveClient} over the browser's media, its composer part (the mic buttons and the live panel,
 * `parts.tsx`), its styles, and the commands `:mute` (`live.mute`, UI-530), `:voice` (`live.voice`, UI-999) and
 * `:live-mode` (`live.mode`, UI-1079). With
 * no `live` part none of it exists: no mic, no panel, no error.
 */

import { type InitApi, reportError } from "omfp/sdk";
import { LiveClient } from "./client.ts";
import { browserLiveMedia } from "./media.ts";
import { LIVE_MODES, LIVE_VOICES } from "./names.ts";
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
  // `:mute` (UI-530): Space and the Mute button of the live panel (UI-183), for the `:` line, the phone's commands
  // sheet (UI-462) and keymap.json.
  omfp.command({
    id: "live.mute",
    title: text.muteCommand,
    description: text.muteDescription,
    aliases: ["mute"],
    enabled: () => client.getSnapshot().local.kind === "running",
    run: () => client.toggleMute(),
  });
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
  // `:live-mode` (UI-1079): how the voice works, on this window's running call at once and on the next calls.
  omfp.command({
    id: "live.mode",
    title: text.modeCommand,
    description: text.modeDescription,
    aliases: ["live-mode"],
    args: () => LIVE_MODES,
    run: ([requested = ""]) => {
      const mode = LIVE_MODES.find((known) => known === requested);
      if (requested !== "" && mode === undefined) {
        reportError(host, text.unknownMode(requested));
        return;
      }
      client.setMode(mode).catch((error: unknown) => reportError(host, error));
    },
  });
  return () => {
    client.dispose();
    style.remove();
  };
}
