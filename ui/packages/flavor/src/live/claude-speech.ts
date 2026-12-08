/** Workspace-scoped agent instructions and tool for the Claude voice spike (DMN-1606). */
import type { Context } from "@omfp/daemon/workspace";
import { claudeSpeechText } from "./claude-call.ts";

const NAME = "claude-live-speech";
const PROMPT = [
  "# Claude live voice",
  "Use `speak_live` for a brief acknowledgement before starting work on a new request, for meaningful progress when useful, and for a short spoken summary at the end. It only plays while this thread has an active Claude voice panel.",
  "Use the user's language. Never include secrets, tool output, or long code verbatim.",
  "Keep the full normal written response; it remains visible and is never read aloud automatically.",
].join("\n");

export const claudeSpeechPlugin = {
  name: NAME,
  inject: ["omfp"],
  apply(ctx: Context): void {
    ctx.agents.context({ prompt: PROMPT }, NAME);
    ctx.agents.tool({
      name: "speak_live",
      label: "Speak in live voice",
      description:
        "Speak a brief acknowledgement, progress update, or final summary to this thread's active Claude voice panel. Does not replace the written reply. No effect outside an active session.",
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
