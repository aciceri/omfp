/**
 * The live voice's window module (`ctx.window.load` of the flavor's `live` part, loaded by every window): this
 * window's {@link LiveClient} over the browser's media, its composer part (the mic buttons and the live panel,
 * `parts.tsx`), its styles, and the commands `:mute` (`live.mute`, UI-183) and `:voice` (`live.voice`, UI-999). With
 * no `live` part none of it exists: no mic, no panel, no error.
 */

import { type InitApi, reportError } from "omfp/sdk";
import { LiveClient } from "./client.ts";
import { browserLiveMedia, type LiveMedia } from "./media.ts";
import { LIVE_VOICES } from "./names.ts";
import { livePart } from "./parts.tsx";
import { text } from "./strings.ts";
import { LIVE_CSS } from "./styles.ts";

export default function live(omfp: InitApi): () => void {
  return installLive(omfp, browserLiveMedia(), "codex", () => {
    // `:voice` (UI-999): the voice of the next calls, every window's, until the daemon restarts.
    omfp.command({
      id: "live.voice",
      title: text.voiceCommand,
      aliases: ["voice"],
      args: () => LIVE_VOICES,
      run: ([voice = ""]) => {
        omfp.callUser("live.voice", { voice }).catch((error: unknown) => reportError(omfp.host, error));
      },
    });
  });
}

/** Install the live composer part and common commands for this window's media adapter and panel layout. */
export function installLive(
  omfp: InitApi,
  media: LiveMedia,
  backend: "codex" | "claude",
  commands: (client: LiveClient) => void,
): () => void {
  const { host } = omfp;
  const client = new LiveClient(host, media);
  const style = document.createElement("style");
  style.dataset.omfp = "live";
  style.textContent = LIVE_CSS;
  document.head.append(style);
  omfp.composer(livePart(client, host, backend));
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
  commands(client);
  return () => {
    client.dispose();
    style.remove();
  };
}
