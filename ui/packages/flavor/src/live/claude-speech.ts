/** Workspace-wide speech tool, with opt-in guidance for spoken replies (DMN-1606, DMN-1611, DMN-1632). */
import type { Context } from "@omfp/daemon/workspace";
import { claudeSpeechText } from "./claude-call.ts";

export const claudeSpeechPlugin = {
  name: "claude-live-speech",
  inject: ["omfp"],
  apply(ctx: Context): void {
    ctx.agents.tool({
      name: "speak_live",
      label: "Speak in live voice",
      description:
        "Only use when the user explicitly requests spoken replies or updates for the current work. " +
        "Do not use on ordinary text turns or to test whether voice is active; a call plays only in this thread's active Claude voice panel. " +
        "For quick requests, speak the answer first. For longer work, speak a brief acknowledgement, meaningful progress, blockers or questions, and the result. " +
        "Speak naturally and briefly in the user's language, without secrets, tool output, code, or URLs. Keep the full written reply.",
      parameters: { type: "object", properties: { text: { type: "string", maxLength: 600 } }, required: ["text"] },
      run(args, { signal }) {
        const text = claudeSpeechText(args.text);
        if (!text) throw new Error("Provide between 1 and 600 characters of spoken text.");
        signal.throwIfAborted();
        // The user host only follows its own active call's thread, and reads successful tool results, not args.
        return {
          content: [
            { type: "text", text: "Speech requested for this thread's active voice panel. Continue in writing too." },
          ],
          details: { claudeLiveSpeech: text },
        };
      },
    });
  },
};
