/** Workspace-scoped agent instructions and tool for the Claude voice spike (DMN-1606). */
import type { Context } from "@omfp/daemon/workspace";
import { claudeSpeechText } from "./claude-call.ts";

const NAME = "claude-live-speech";
const PROMPT = [
  "# Claude live voice",
  "When Claude live voice is active, assume the user may not be looking at the screen. Always communicate the essentials through `speak_live` without waiting to be asked. The tool only plays while this thread has an active Claude voice panel.",
  "For a quick question you can answer immediately, make your first action a `speak_live` call with the answer itself: no filler, preamble, or written draft before the call. For longer work, first call `speak_live` with a brief acknowledgement before starting, then proactively keep the user updated as work progresses. Speak at meaningful milestones: say what you found or finished and what you are doing next. If a long step is still running, give a brief status update rather than going silent until it ends. Speak up when you need input or hit a blocker, then speak the result before finishing. Do not send a written-only answer in live voice.",
  "Speak in short, natural, conversational sentences in the user's language. Say just what they need to hear; do not read the written response verbatim or speak secrets, tool output, code, or URLs.",
  "Keep the full normal written response in the thread. Ordinary text is never read aloud automatically.",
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
