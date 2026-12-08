/** The opt-in Claude speech window entry (UI-1300); shares the standard live composer and panel. */

import { type InitApi, reportError } from "omfp/sdk";
import { claudeClientMedia } from "./claude-client-media.ts";
import { installLive } from "./index.tsx";
import type { LiveMedia } from "./media.ts";
import { text } from "./strings.ts";

export default function claude(omfp: InitApi): () => void {
  return installClaudeLive(omfp, claudeClientMedia());
}

/** Registers the alternate live adapter; tests supply a fake browser mic and playback. */
export function installClaudeLive(omfp: InitApi, media: LiveMedia): () => void {
  return installLive(omfp, media, "claude", (client) => {
    omfp.command({
      id: "live.claude.finish",
      title: text.finishCommand,
      aliases: ["live-finish"],
      enabled: () => client.canFinish,
      run: () => {
        void client.finish()?.catch((error: unknown) => reportError(omfp.host, error));
      },
    });
    omfp.command({
      id: "live.claude.login",
      title: text.loginCommand,
      aliases: ["claude-login"],
      run: () => {
        void omfp.callUser("live.claude.login", {}).catch((error: unknown) => reportError(omfp.host, error));
      },
    });
  });
}
